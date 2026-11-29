import { randomUUID } from 'node:crypto';
import {
  requestTimestamp,
  runJournalPass,
  webhookAddressProblem,
  webhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  type CheckpointSigning,
  type JournalPassResult,
  type OutgoingAddressRules,
} from '@ledger/domain';
import { DomainError, withScope, type Pool } from '@ledger/persistence';
import { failureReason, NOTICE_RETRY_DELAYS, type OutgoingCall } from './notices.js';
import { resolvedAddressProblem } from './outbound.js';
import { runLeases, type WorkObserver } from './work-metrics.js';

/**
 * Signed checkpoints of the journal (docs/design/journal-checkpoints.md). A worker leases an organization's tree,
 * takes in the entries it does not hold yet and signs a checkpoint when one is due, all in one transaction that
 * checks the lease before it commits. A second queue asks the time-stamp authority for a token over each checkpoint
 * and posts it to the organization's webhook, outside any transaction, and records each attempt as a row.
 */

const ATTEMPT_LIMIT = 5;
const CALL_TIMEOUT_MS = 10_000;

export interface JournalWorkerOptions {
  signing: CheckpointSigning;
  /** Whether an http:// authority or webhook is called, and a webhook on this computer or a private network. */
  addresses: OutgoingAddressRules;
  /** How the authority is asked; a test replaces it. */
  fetch?: typeof fetch;
  /** How a checkpoint is posted to a webhook; a test replaces it. */
  webhook?: (call: OutgoingCall) => Promise<void>;
  batch?: number;
  askedSeconds?: number;
  idleSeconds?: number;
  retryDelays?: number[];
  owner?: string;
  limit?: number;
  leaseSeconds?: number;
  observer?: WorkObserver;
  /** Runs inside the pass's transaction, before the lease is checked for the last time; a test waits here. */
  beforeCommit?: () => Promise<void>;
}

export interface JournalTreeLease {
  tenant_id: string;
  generation: string;
  lease_owner: string;
  worker_id: string;
}

export async function leaseJournalTrees(
  pool: Pool,
  options: { owner?: string; limit?: number; leaseSeconds?: number } = {},
): Promise<JournalTreeLease[]> {
  return (
    await pool.query<JournalTreeLease>('SELECT * FROM ledger_lease_journal_trees($1,$2,$3)', [
      options.owner ?? randomUUID(),
      options.limit ?? 20,
      options.leaseSeconds ?? 60,
    ])
  ).rows;
}

/**
 * One pass over a leased organization's journal. Returns null when the lease was lost before the pass began, and
 * throws, committing nothing, when it was lost before the pass could commit.
 */
export async function processJournalTree(
  pool: Pool,
  lease: JournalTreeLease,
  options: JournalWorkerOptions,
): Promise<JournalPassResult | null> {
  return withScope(pool, { id: lease.worker_id, tenantId: lease.tenant_id }, async (client) => {
    // The worker's own row first; then the requests and the journal are read.
    const held = await client.query<{ available_at: Date }>(
      `SELECT available_at FROM journal_trees WHERE tenant_id=$1 AND generation=$2 AND lease_owner=$3
       AND lease_until>clock_timestamp() FOR UPDATE`,
      [lease.tenant_id, lease.generation, lease.lease_owner],
    );
    if (!held.rowCount) return null;
    options.observer?.waited('journal_checkpoint', held.rows[0]!.available_at);
    const result = await runJournalPass(client, lease.tenant_id, options);
    if (options.beforeCommit) await options.beforeCommit();
    const done = await client.query(
      `UPDATE journal_trees SET lease_owner=NULL,lease_until=NULL,available_at=$1,asked_from=$2
       WHERE tenant_id=$3 AND generation=$4 AND lease_owner=$5 AND lease_until>clock_timestamp()`,
      [result.nextAt, result.askedFrom, lease.tenant_id, lease.generation, lease.lease_owner],
    );
    if (done.rowCount !== 1) throw new DomainError(409, 'worker_lease_expired', 'Worker lost its lease before commit');
    return result;
  });
}

async function releaseTree(pool: Pool, lease: JournalTreeLease): Promise<void> {
  await withScope(pool, { id: lease.worker_id, tenantId: lease.tenant_id }, async (client) => {
    await client.query(
      `UPDATE journal_trees SET lease_owner=NULL,lease_until=NULL,available_at=clock_timestamp()+interval '60 seconds',
         asked_from=clock_timestamp()+interval '60 seconds'
       WHERE tenant_id=$1 AND generation=$2 AND lease_owner=$3`,
      [lease.tenant_id, lease.generation, lease.lease_owner],
    );
  });
}

export interface CheckpointDeliveryLease {
  tenant_id: string;
  checkpoint_id: string;
  channel: 'timestamp' | 'webhook';
  generation: string;
  lease_owner: string;
  worker_id: string;
}

export async function leaseCheckpointDeliveries(
  pool: Pool,
  options: { owner?: string; limit?: number; leaseSeconds?: number } = {},
): Promise<CheckpointDeliveryLease[]> {
  return (
    await pool.query<CheckpointDeliveryLease>('SELECT * FROM ledger_lease_checkpoint_deliveries($1,$2,$3)', [
      options.owner ?? randomUUID(),
      options.limit ?? 20,
      options.leaseSeconds ?? 60,
    ])
  ).rows;
}

const deliveryHeld = `SELECT available_at FROM journal_checkpoint_deliveries WHERE tenant_id=$1 AND checkpoint_id=$2
  AND channel=$3 AND state='leased' AND generation=$4 AND lease_owner=$5 AND lease_until>clock_timestamp()`;

interface PreparedDelivery {
  id: string;
  note: string;
  origin: string;
  treeSize: string;
  rootHash: string;
  signedAt: string;
  publicKey: string;
  organization: { id: string; name: string };
  attempts: number;
  webhook: { url: string; secret: string } | null;
}

/** The body of a checkpoint posted to an organization's webhook. */
export function checkpointWebhookBody(checkpoint: Omit<PreparedDelivery, 'attempts' | 'webhook'>) {
  return {
    version: 'ledger.checkpoint.1',
    id: checkpoint.id,
    organization: checkpoint.organization,
    origin: checkpoint.origin,
    treeSize: checkpoint.treeSize,
    rootHash: Buffer.from(checkpoint.rootHash, 'hex').toString('base64'),
    signedAt: checkpoint.signedAt,
    note: checkpoint.note,
    publicKey: checkpoint.publicKey,
  };
}

async function postCheckpoint(call: OutgoingCall, rules: OutgoingAddressRules): Promise<void> {
  const problem = await resolvedAddressProblem(call.url, rules);
  if (problem) throw new Error(problem);
  const response = await fetch(call.url, {
    method: 'POST',
    headers: call.headers,
    body: call.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (response.status < 200 || response.status > 299)
    throw new Error(`The webhook answered ${response.status} ${response.statusText}`.trim());
}

/**
 * Asks for one leased checkpoint's time-stamp, or posts it to the webhook, and records the attempt. Returns false
 * when the lease was lost and nothing was recorded.
 */
export async function sendLeasedCheckpoint(
  pool: Pool,
  lease: CheckpointDeliveryLease,
  options: JournalWorkerOptions,
): Promise<boolean> {
  const scope = { id: lease.worker_id, tenantId: lease.tenant_id };
  const params = [lease.tenant_id, lease.checkpoint_id, lease.channel, lease.generation, lease.lease_owner];
  const prepared = await withScope(pool, scope, async (client): Promise<PreparedDelivery | null> => {
    const held = await client.query<{ available_at: Date }>(deliveryHeld, params);
    if (!held.rowCount) return null;
    options.observer?.waited('checkpoint_delivery', held.rows[0]!.available_at);
    const checkpoint = (
      await client.query<{
        note: string;
        origin: string;
        tree_size: string;
        root_hash: string;
        signed_at: Date;
        public_key: string;
        name: string;
      }>(
        `SELECT c.note,c.origin,c.tree_size::text,c.root_hash,c.signed_at,c.public_key,t.name
         FROM journal_checkpoints c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2`,
        [lease.tenant_id, lease.checkpoint_id],
      )
    ).rows[0]!;
    const attempts = Number(
      (
        await client.query<{ count: string }>(
          'SELECT count(*) AS count FROM journal_checkpoint_attempts WHERE tenant_id=$1 AND checkpoint_id=$2 AND channel=$3',
          [lease.tenant_id, lease.checkpoint_id, lease.channel],
        )
      ).rows[0]!.count,
    );
    const webhook =
      lease.channel === 'webhook'
        ? ((
            await client.query<{ url: string; secret: string }>(
              'SELECT url,secret FROM notice_webhooks WHERE tenant_id=$1 AND checkpoints',
              [lease.tenant_id],
            )
          ).rows[0] ?? null)
        : null;
    return {
      id: lease.checkpoint_id,
      note: checkpoint.note,
      origin: checkpoint.origin,
      treeSize: checkpoint.tree_size,
      rootHash: checkpoint.root_hash,
      signedAt: checkpoint.signed_at.toISOString(),
      publicKey: checkpoint.public_key,
      organization: { id: lease.tenant_id, name: checkpoint.name },
      attempts,
      webhook,
    };
  });
  if (!prepared) return false;
  const attempt = prepared.attempts + 1;
  let outcome: 'kept' | 'sent' | 'failed' | 'given_up';
  let reason: string | null = null;
  let response: Buffer | null = null;
  const authority = options.signing.timestampUrl;
  if (lease.channel === 'timestamp') {
    if (!authority) {
      outcome = 'given_up';
      reason = 'This Ledger no longer names a time-stamp authority';
    } else {
      const call = await requestTimestamp(authority, prepared.note, {
        httpAllowed: options.addresses.http,
        fetch: options.fetch,
      });
      if (call.outcome === 'kept') {
        outcome = 'kept';
        response = call.response;
      } else {
        outcome = attempt >= ATTEMPT_LIMIT ? 'given_up' : 'failed';
        reason = call.reason;
      }
    }
  } else {
    const unsendable = !prepared.webhook
      ? 'The organization’s webhook no longer takes checkpoints'
      : webhookAddressProblem(prepared.webhook.url, options.addresses);
    if (unsendable) {
      outcome = 'given_up';
      reason = unsendable;
    } else
      try {
        const { attempts: _attempts, webhook: _webhook, ...checkpoint } = prepared;
        const body = JSON.stringify(checkpointWebhookBody(checkpoint));
        const timestamp = String(Math.floor(Date.now() / 1000));
        await (options.webhook ?? ((call: OutgoingCall) => postCheckpoint(call, options.addresses)))({
          url: prepared.webhook!.url,
          body,
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Ledger checkpoints',
            [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
            [WEBHOOK_SIGNATURE_HEADER]: webhookSignature(prepared.webhook!.secret, timestamp, body),
          },
        });
        outcome = 'sent';
      } catch (error) {
        reason = failureReason(error, 'webhook');
        outcome = attempt >= ATTEMPT_LIMIT ? 'given_up' : 'failed';
      }
  }
  const delays = options.retryDelays ?? NOTICE_RETRY_DELAYS;
  return withScope(pool, scope, async (client) => {
    // The worker's own queue row first; a worker that lost its lease records nothing.
    const held = await client.query(`${deliveryHeld} FOR UPDATE`, params);
    if (!held.rowCount) return false;
    await client.query(
      `INSERT INTO journal_checkpoint_attempts(id,tenant_id,checkpoint_id,channel,attempt,attempted_at,outcome,reason,
         authority,response) VALUES($1,$2,$3,$4,$5,clock_timestamp(),$6,$7,$8,$9)`,
      [
        randomUUID(),
        lease.tenant_id,
        lease.checkpoint_id,
        lease.channel,
        attempt,
        outcome,
        reason?.slice(0, 300) ?? null,
        outcome === 'kept' ? authority : null,
        response,
      ],
    );
    const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
    const updated = await client.query(
      `UPDATE journal_checkpoint_deliveries SET state=$1,lease_owner=NULL,lease_until=NULL,
         available_at=CASE WHEN $1='pending' THEN clock_timestamp()+make_interval(secs=>$2) ELSE available_at END
       WHERE tenant_id=$3 AND checkpoint_id=$4 AND channel=$5 AND generation=$6 AND state='leased'
         AND lease_until>clock_timestamp()`,
      [
        outcome === 'failed' ? 'pending' : 'done',
        delay,
        lease.tenant_id,
        lease.checkpoint_id,
        lease.channel,
        lease.generation,
      ],
    );
    if (updated.rowCount !== 1)
      throw new DomainError(409, 'worker_lease_expired', 'Worker lost its lease before commit');
    return true;
  });
}

/** One pass: the organizations whose journal is due, then the checkpoints waiting for a time-stamp or a post. */
export async function runDueJournalCheckpoints(pool: Pool, options: JournalWorkerOptions): Promise<number> {
  // A pass that found nothing to do is complete too, and does not keep the workers' loop from resting.
  let worked = 0;
  await runLeases(
    'journal_checkpoint',
    await leaseJournalTrees(pool, options),
    options.observer,
    async (lease) => {
      const result = await processJournalTree(pool, lease, options);
      if (result && (result.leaves || result.checkpointId)) worked += 1;
      return result !== null;
    },
    (lease) => releaseTree(pool, lease),
  );
  // An attempt that failed before it was recorded is leased again once its lease runs out.
  const sent = await runLeases(
    'checkpoint_delivery',
    await leaseCheckpointDeliveries(pool, options),
    options.observer,
    (lease) => sendLeasedCheckpoint(pool, lease, options),
    async () => undefined,
  );
  return worked + sent;
}
