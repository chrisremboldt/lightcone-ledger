import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/index.js';
import { runCli } from '../../packages/cli/src/cli.js';
import {
  leaseCheckpointDeliveries,
  leaseJournalTrees,
  processJournalTree,
  sendLeasedCheckpoint,
  type JournalTreeLease,
  type JournalWorkerOptions,
  type OutgoingCall,
} from '../../apps/workers/src/index.js';
import type {
  FindingPacket,
  FindingPacketRecord,
  JournalCheckpointListResponse,
  JournalCheckpointResponse,
  JournalConsistencyResponse,
  JournalStatusResponse,
  JournalKeysResponse,
  JournalProofResponse,
  RecordProduction,
  SubjectFindingListResponse,
} from '../../packages/contracts/src/index.js';
import { getRulePackVersion } from '../../packages/domain/src/rule-pack-registry.js';
import {
  canonicalDigest,
  canonicalize,
  entryHash,
  merkleLeafHash,
  merkleNodeHash,
  sha256,
  signCheckpoint,
  verifyCheckpoint,
  verifyMerkleConsistency,
  type NoteSigner,
} from '../../packages/integrity/src/index.js';
import { createPool, MemoryObjectStore, withScope, type AuthContext } from '../../packages/persistence/src/index.js';
import { verifyFindingPacket } from '../../tools/verifier/finding-packet.mjs';
import { readZip, verifyRecordProduction } from '../../tools/verifier/record-production.mjs';
import { startTimestampAuthority, type TimestampAuthority } from '../timestamp-authority.js';
import { toySigner } from '../unit/journal-proof-fixture.js';
import { coverageTenant, trainingRecords, type CoverageTenant } from './coverage-tenant.js';
import {
  addLinks,
  classifierCapabilities,
  distinctWords,
  fileClassifiedReport,
  hazardFromReport,
  wordsFound,
  type Send,
} from './report-classification-fixtures.js';
import { settleOwnedWork } from './worker-queue.js';

const ORIGIN = 'ledger.example.org';
const TABLES = [
  'journal_trees',
  'journal_checkpoint_requests',
  'journal_leaves',
  'journal_tree_nodes',
  'journal_checkpoints',
  'journal_checkpoint_deliveries',
  'journal_checkpoint_attempts',
  'journal_tree_problems',
] as const;
const HISTORY = [
  'journal_leaves',
  'journal_tree_nodes',
  'journal_checkpoints',
  'journal_checkpoint_attempts',
  'journal_tree_problems',
];

/** The tree as RFC 6962 defines it, from the entry hashes in leaf order: the reference the stored tree is held to. */
function naiveRoot(entryHashes: readonly string[]): Buffer {
  if (entryHashes.length === 1) return merkleLeafHash(Buffer.from(entryHashes[0]!, 'hex'));
  let k = 1;
  while (k * 2 < entryHashes.length) k *= 2;
  return merkleNodeHash(naiveRoot(entryHashes.slice(0, k)), naiveRoot(entryHashes.slice(k)));
}

/**
 * Signed checkpoints of the journal, with the workers' own functions over two fictional organizations: the pass that
 * counts entries into each organization's tree and signs, the time-stamp asked of a stand-in authority, the proof
 * issued beside a production of records, and the command that checks a database against checkpoints kept outside.
 */
describe.runIf(process.env.LEDGER_ENV !== 'staging')('signed checkpoints of the journal', () => {
  let a: CoverageTenant;
  let b: CoverageTenant;
  let app: Awaited<ReturnType<typeof createApp>>;
  let authority: TimestampAuthority;
  let signer: NoteSigner;
  let options: JournalWorkerOptions;
  const pool = createPool();
  const workers = createPool(process.env.WORKER_DATABASE_URL);
  const worker = (tenant: CoverageTenant): AuthContext => ({
    id: `${tenant.tenantId}:worker`,
    tenantId: tenant.tenantId,
    name: 'worker',
    capabilities: [],
    revision: 1,
  });

  /** Leases one organization's tree to this test, as the lease function would, and no other organization's. */
  async function lease(tenant: CoverageTenant, seconds = 60): Promise<JournalTreeLease> {
    const owner = randomUUID();
    const leased = await tenant.admin.query<{ generation: string }>(
      `UPDATE journal_trees SET lease_owner=$1,lease_until=clock_timestamp()+make_interval(secs=>$2),generation=generation+1
       WHERE tenant_id=$3 RETURNING generation::text`,
      [owner, seconds, tenant.tenantId],
    );
    return {
      tenant_id: tenant.tenantId,
      generation: leased.rows[0]!.generation,
      lease_owner: owner,
      worker_id: `${tenant.tenantId}:worker`,
    };
  }
  const pass = async (tenant: CoverageTenant, extra: Partial<JournalWorkerOptions> = {}) =>
    (await processJournalTree(workers, await lease(tenant), { ...options, ...extra }))!;
  const leaves = async (tenant: CoverageTenant) =>
    (
      await tenant.admin.query<{
        leaf_index: string;
        event_id: string;
        stream_id: string;
        sequence: string;
        entry_hash: string;
      }>(
        'SELECT leaf_index::text,event_id,stream_id,stream_sequence::text AS sequence,entry_hash FROM journal_leaves WHERE tenant_id=$1 ORDER BY journal_leaves.leaf_index',
        [tenant.tenantId],
      )
    ).rows;
  const checkpoint = async (tenant: CoverageTenant, id: string) =>
    (
      await tenant.admin.query<{
        id: string;
        tree_size: string;
        root_hash: string;
        origin: string;
        note: string;
        cause: string;
        signed_at: Date;
      }>(
        'SELECT id,tree_size::text,root_hash,origin,note,cause,signed_at FROM journal_checkpoints WHERE tenant_id=$1 AND id=$2',
        [tenant.tenantId, id],
      )
    ).rows[0]!;
  /** What the organization's webhook received, when a test set one that takes checkpoints. */
  const posted: OutgoingCall[] = [];
  /** Sends every checkpoint of these two organizations that waits for a time-stamp or a post. */
  async function send(): Promise<number> {
    let sent = 0;
    for (const delivery of await leaseCheckpointDeliveries(workers, { limit: 100 }))
      if (
        [a.tenantId, b.tenantId].includes(delivery.tenant_id) &&
        (await sendLeasedCheckpoint(workers, delivery, {
          ...options,
          retryDelays: [0],
          webhook: async (call) => void posted.push(call),
        }))
      )
        sent += 1;
    return sent;
  }
  /** The command-line client, in process, as the person who keeps the organization's records. */
  async function ledger(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const response = await app.inject({
        method: (init.method ?? 'GET') as 'GET',
        url: url.pathname + url.search,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
      });
      return new Response(response.rawPayload.byteLength ? response.rawPayload : null, {
        status: response.statusCode,
        headers: response.headers as Record<string, string>,
      });
    }) as typeof fetch;
    const code = await runCli(argv, {
      env: { LEDGER_API_URL: 'http://ledger.invalid', LEDGER_TOKEN: `ledger-dev-${a.operator.id}` },
      folders: [tmpdir()],
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetcher,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  async function produce(tenant: CoverageTenant): Promise<RecordProduction> {
    const produced = await tenant.call(tenant.operator, 'POST', '/v1/record-productions', {
      reason: 'Training records asked for at an inspection',
      requestedBy: 'Inspector, regional office',
    });
    expect(produced.statusCode, produced.body).toBe(201);
    return produced.json().record;
  }
  const proofOf = async (tenant: CoverageTenant, id: string) => {
    const read = await tenant.call(tenant.operator, 'GET', `/v1/record-productions/${id}/journal-proof`);
    expect(read.statusCode, read.body).toBe(200);
    return read.json() as JournalProofResponse;
  };
  /** What psql would print for the check's query, for these two organizations only. */
  async function journalCheck(args: string[]) {
    const query = spawnSync(process.execPath, ['tools/verifier/journal-check.mjs', '--query'], {
      encoding: 'utf8',
    }).stdout;
    const rows = await a.admin.query<{ json_build_object: { tenant: string } }>(query);
    const lines = rows.rows
      .map((row) => row.json_build_object)
      .filter((item) => [a.tenantId, b.tenantId].includes(item.tenant))
      .map((item) => JSON.stringify(item))
      .join('\n');
    const run = spawnSync(process.execPath, ['tools/verifier/journal-check.mjs', ...args], {
      input: lines,
      encoding: 'utf8',
    });
    return { status: run.status, result: JSON.parse(run.stdout) };
  }

  beforeAll(async () => {
    a = await coverageTenant('journal-a');
    b = await coverageTenant('journal-b');
    signer = toySigner();
    authority = await startTimestampAuthority();
    const keys = { origin: ORIGIN, current: signer.publicKey, retired: [] };
    // The API of a deployment that signs checkpoints: it is given the public key and never signs.
    app = await createApp({ pool, env: 'test', objectStore: new MemoryObjectStore(), journalCheckpoints: keys });
    await app.ready();
    options = {
      signing: { ...keys, signers: [signer], intervalSeconds: 3600, timestampUrl: authority.url },
      addresses: { http: true, privateAddresses: true },
      askedSeconds: 0,
    };
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-1', 'JOURNAL-P-2', 'JOURNAL-P-3']));
    await b.importRecords('person.training', trainingRecords(['JOURNAL-P-9']));
    // The lease function gives every organization its tree row and name; these leases are given back at once.
    const owner = randomUUID();
    await leaseJournalTrees(workers, { owner, limit: 100, leaseSeconds: 5 });
    await a.admin.query('UPDATE journal_trees SET lease_owner=NULL,lease_until=NULL WHERE lease_owner=$1', [owner]);
  });
  afterAll(async () => {
    if (a && b) await settleOwnedWork([a.prefix, b.prefix]);
    await app.close();
    await authority.close();
    await a.close();
    await b.close();
    await pool.end();
    await workers.end();
  });

  it('counts each organization’s entries into its own tree, signs its head, and adds nothing twice', async () => {
    const tree = (await a.admin.query('SELECT journal_id FROM journal_trees WHERE tenant_id=$1', [a.tenantId])).rows[0];
    expect(tree.journal_id).toMatch(/^[a-f0-9]{16}$/);
    const first = await pass(a);
    const events = await a.admin.query<{ id: string; entry_hash: string }>(
      'SELECT id,entry_hash FROM journal_events WHERE tenant_id=$1',
      [a.tenantId],
    );
    const counted = await leaves(a);
    expect(first).toMatchObject({ leaves: events.rowCount, more: false, problems: 0 });
    expect(counted.map((leaf) => Number(leaf.leaf_index))).toEqual(counted.map((_, index) => index));
    const byId = new Map(events.rows.map((event) => [event.id, event.entry_hash]));
    for (const leaf of counted) expect(leaf.entry_hash).toBe(byId.get(leaf.event_id));
    // Each stream's entries are counted in their order, whatever the order of the streams.
    const last = new Map<string, number>();
    for (const leaf of counted) {
      expect(Number(leaf.sequence)).toBe((last.get(leaf.stream_id) ?? 0) + 1);
      last.set(leaf.stream_id, Number(leaf.sequence));
    }
    const signed = await checkpoint(a, first.checkpointId!);
    expect(signed).toMatchObject({
      tree_size: String(counted.length),
      origin: `${ORIGIN}/journal/${tree.journal_id}`,
      cause: 'interval',
      root_hash: naiveRoot(counted.map((leaf) => leaf.entry_hash)).toString('hex'),
    });
    // The note is a tlog-checkpoint: the log's signature under the origin, and the deployment's own statement of
    // time under a name of its own, which no tool can take for the log's signature or for a witness.
    expect(signed.note.startsWith(`${signed.origin}\n${counted.length}\n`)).toBe(true);
    expect(verifyCheckpoint(signed.note, [signer.publicKey])).toMatchObject({
      treeSize: counted.length,
      signedAt: signed.signed_at.getTime() / 1000,
      clockName: `${ORIGIN}/clock`,
    });
    expect(verifyCheckpoint(signed.note, [toySigner().publicKey])).toBeNull();
    // Nothing new: no leaf, no checkpoint, and the next pass an interval after the checkpoint.
    const again = await pass(a);
    expect(again).toMatchObject({ leaves: 0, checkpointId: null, problems: 0 });
    expect(again.nextAt.getTime()).toBe(signed.signed_at.getTime() + 3_600_000);
    expect((await leaves(a)).length).toBe(counted.length);
    // The other organization's tree is its own: its own name, its own leaves, its own head.
    const other = await pass(b);
    const otherSigned = await checkpoint(b, other.checkpointId!);
    expect(otherSigned.origin).not.toBe(signed.origin);
    expect(otherSigned.root_hash).toBe(naiveRoot((await leaves(b)).map((leaf) => leaf.entry_hash)).toString('hex'));
    // In batches: a pass that stops at its bound signs nothing and asks to run again at once.
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-4', 'JOURNAL-P-5']));
    const partial = await pass(a, { batch: 1 });
    expect(partial).toMatchObject({ leaves: 1, more: true, checkpointId: null });
    expect((await pass(a)).more).toBe(false);
  });

  it('keeps every table to its organization, under row-level security and through every route', async () => {
    for (const table of TABLES) {
      const own = await a.admin.query(`SELECT count(*)::int AS rows FROM ${table} WHERE tenant_id=$1`, [a.tenantId]);
      for (const scope of [b.actor, worker(b)]) {
        const seen = await withScope(scope === b.actor ? pool : workers, scope, async (client) => ({
          other: (await client.query(`SELECT count(*)::int AS rows FROM ${table} WHERE tenant_id=$1`, [a.tenantId]))
            .rows[0].rows,
          all: (await client.query(`SELECT count(*)::int AS rows FROM ${table}`)).rows[0].rows,
          own: (await client.query(`SELECT count(*)::int AS rows FROM ${table} WHERE tenant_id=$1`, [b.tenantId]))
            .rows[0].rows,
        }));
        expect(seen.other, table).toBe(0);
        expect(seen.all, table).toBe(seen.own);
      }
      if (['journal_trees', 'journal_leaves', 'journal_tree_nodes', 'journal_checkpoints'].includes(table))
        expect(own.rows[0].rows, table).toBeGreaterThan(0);
    }
    // A worker scoped to one organization cannot write a row of another's, whatever the table grants.
    await expect(
      withScope(workers, worker(b), (client) =>
        client.query(
          `INSERT INTO journal_tree_problems(id,tenant_id,key,kind,detail) VALUES($1,$2,'stream:x','stream','{}')`,
          [randomUUID(), a.tenantId],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withScope(workers, worker(b), (client) =>
        client.query('INSERT INTO journal_checkpoint_requests(tenant_id,id) VALUES($1,$2)', [a.tenantId, randomUUID()]),
      ),
    ).rejects.toThrow(/row-level security/);
    // The API's role reads the tree and writes none of it.
    for (const table of ['journal_leaves', 'journal_tree_nodes', 'journal_checkpoints', 'journal_tree_problems'])
      await expect(
        withScope(pool, a.actor, (client) => client.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [a.tenantId])),
        table,
      ).rejects.toThrow(/permission denied/);
    await expect(
      withScope(pool, a.actor, (client) =>
        client.query(
          `INSERT INTO journal_leaves(tenant_id,leaf_index,event_id,stream_id,stream_sequence,entry_hash)
           SELECT tenant_id,leaf_index+100000,event_id,stream_id,stream_sequence+100000,entry_hash FROM journal_leaves LIMIT 1`,
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    // Through the API: one organization's sizes prove nothing about another's tree.
    const size = (await leaves(a)).length;
    const other = await b.call(b.operator, 'GET', `/v1/journal/consistency?first=1&second=${size}`);
    expect(other.statusCode, other.body).toBe(400);
  });

  it('never changes or removes what it wrote: leaves, nodes, checkpoints, attempts and refusals are history', async () => {
    for (const table of HISTORY) {
      for (const statement of [
        `UPDATE ${table} SET tenant_id=tenant_id WHERE tenant_id=$1`,
        `DELETE FROM ${table} WHERE tenant_id=$1`,
      ]) {
        const rows = await a.admin.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1 LIMIT 1`, [a.tenantId]);
        if (rows.rowCount)
          await expect(a.admin.query(statement, [a.tenantId]), statement).rejects.toThrow(
            /append-only history cannot be modified/,
          );
      }
    }
    await expect(
      a.admin.query(`UPDATE journal_trees SET journal_id='0000000000000000' WHERE tenant_id=$1`, [a.tenantId]),
    ).rejects.toThrow(/keeps its name/);
    await expect(a.admin.query('DELETE FROM journal_trees WHERE tenant_id=$1', [a.tenantId])).rejects.toThrow(
      /keeps its name/,
    );
  });

  it('commits nothing when the worker lost its lease: no leaf, no node, no checkpoint', async () => {
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-6']));
    const before = (await leaves(a)).length;
    const checkpoints = await a.admin.query(
      'SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1',
      [a.tenantId],
    );
    const short = await lease(a, 1);
    await expect(
      processJournalTree(workers, short, {
        ...options,
        beforeCommit: () => new Promise((resolve) => setTimeout(resolve, 1300)),
      }),
    ).rejects.toMatchObject({ code: 'worker_lease_expired' });
    expect((await leaves(a)).length).toBe(before);
    expect(
      (await a.admin.query('SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1', [a.tenantId]))
        .rows[0].rows,
    ).toBe(checkpoints.rows[0].rows);
    // A worker that never held the lease does not begin.
    expect(await processJournalTree(workers, { ...short, lease_owner: randomUUID() }, options)).toBeNull();
    // The work is still there for the worker that holds the next lease.
    expect((await pass(a)).leaves).toBeGreaterThan(0);
  });

  it('gives a production of records its proof once a checkpoint covers it, and the verifier checks it offline', async () => {
    const record = await produce(a);
    expect(record.format).toBe('ledger.record-production.2');
    const waiting = await proofOf(a, record.id);
    expect(waiting).toMatchObject({
      state: 'waiting',
      proof: null,
      statement: expect.stringMatching(/No checkpoint covers this export yet/),
    });
    // The production asked for a checkpoint: the next pass signs one though the interval has not passed.
    const covering = await pass(a);
    expect((await checkpoint(a, covering.checkpointId!)).cause).toBe('export');
    expect(
      (
        await a.admin.query('SELECT count(*)::int AS rows FROM journal_checkpoint_requests WHERE tenant_id=$1', [
          a.tenantId,
        ])
      ).rows[0].rows,
    ).toBe(0);
    const ready = await proofOf(a, record.id);
    expect(ready).toMatchObject({
      state: 'ready',
      proof: {
        format: 'ledger.journal-proof.1',
        tenantId: a.tenantId,
        export: { id: record.id, manifestDigest: record.manifestSha256 },
        notCovered: [],
      },
    });
    const download = await a.call(a.operator, 'GET', `/v1/record-productions/${record.id}/content`);
    const zip = download.rawPayload;
    const entries = readZip(zip, { list: [], add() {}, check: (condition: unknown) => Boolean(condition) });
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
    // The file says inside itself where checkpoints stood when it was made, and carries the latest signed one.
    expect(manifest.checkpoint).toMatchObject({
      state: 'proof_follows',
      origin: expect.stringMatching(/^ledger\.example\.org\/journal\/[a-f0-9]{16}$/),
      publicKeySha256: sha256(signer.publicKey),
    });
    expect(verifyCheckpoint(manifest.checkpoint.latest, [signer.publicKey])).not.toBeNull();
    const index = entries.get('index.html')!.toString('utf8');
    expect(index).toContain('<h2>Journal checkpoint</h2>');
    expect(index).toContain('The time is this deployment’s own statement.');
    expect(manifest.journal.length).toBeGreaterThan(0);
    const journal = { proof: ready.proof, keys: [signer.publicKey] };
    const verified = verifyRecordProduction(zip, { journal });
    expect(verified).toMatchObject({
      status: 'verified',
      authenticity: expect.stringMatching(/named by the journal entry that records the production/),
      checkpoint: {
        status: 'verified',
        issue: 'under_checkpoint',
        positions: { stated: manifest.journal.length, proved: manifest.journal.length },
      },
    });
    expect(verified.notChecked.join('\n')).not.toMatch(/journal positions are those of the organization/);
    // Without the proof, or with another key, it is not shown to be the file that was produced.
    expect(verifyRecordProduction(zip)).toMatchObject({
      status: 'internally_consistent',
      checkpoint: { status: 'not_given' },
    });
    expect(verifyRecordProduction(zip, { journal: { ...journal, keys: [toySigner().publicKey] } })).toMatchObject({
      status: 'failed',
      issues: [{ code: 'checkpoint_key' }],
    });
    // The same proof whenever it is asked for.
    expect(canonicalDigest((await proofOf(a, record.id)).proof)).toBe(canonicalDigest(ready.proof));
    // Another organization cannot read it, and its own later production has its own.
    expect((await b.call(b.operator, 'GET', `/v1/record-productions/${record.id}/journal-proof`)).statusCode).toBe(404);
  });

  it('gives a finding packet its proof: its issue and every journal entry it carries, under one checkpoint', async () => {
    const pilot = `${a.prefix}-PILOT-AVERY`;
    await a.importRecords('person.certificate', [
      {
        subjectId: pilot,
        credentialKind: 'remote_pilot_certificate',
        credentialNumber: 'RP-1',
        recordedStatus: 'suspended',
      },
    ]);
    await a.adopt(getRulePackVersion('ledger.part107', 2)!, 'active');
    await a.settle();
    const query = `subjectKind=person&subjectId=${encodeURIComponent(pilot)}&subjectScope=source&sourceId=${a.sourceId}`;
    const read = await a.call(a.actor, 'GET', `/v1/findings?${query}`);
    expect(read.statusCode, read.body).toBe(200);
    const found = (read.json() as SubjectFindingListResponse).findings.find(
      (item) => item.ruleId === 'ledger.part107.107.12.b',
    );
    expect(found).toBeDefined();
    const issued = await a.call(a.actor, 'POST', '/v1/finding-packets', { findingId: found!.id });
    expect(issued.statusCode, issued.body).toBe(201);
    const record = issued.json().record as FindingPacketRecord;
    expect(record.format).toBe('ledger.finding-packet.3');
    const url = `/v1/finding-packets/${record.id}`;
    expect((await a.call(a.actor, 'GET', `${url}/journal-proof`)).json()).toMatchObject({
      state: 'waiting',
      proof: null,
    });
    await pass(a);
    const { state, proof } = (await a.call(a.actor, 'GET', `${url}/journal-proof`)).json() as JournalProofResponse;
    expect(state).toBe('ready');
    const packet = (await a.call(a.actor, 'GET', `${url}/content`)).json() as FindingPacket;
    expect(packet.manifest.checkpoint.state).toBe('proof_follows');
    expect(proof!.positions).toHaveLength(packet.events.length);
    const verified = verifyFindingPacket(packet, { journal: { proof, keys: [signer.publicKey] } });
    expect(verified).toMatchObject({
      status: 'verified',
      authenticity: { checked: true },
      checkpoint: {
        status: 'verified',
        issue: 'under_checkpoint',
        positions: { stated: packet.events.length, proved: packet.events.length },
      },
    });
    expect(verified.notChecked.join('\n')).not.toMatch(/Journal membership/);
    // The proof of one export does not pass for another.
    const other = await produce(a);
    await pass(a);
    const { proof: otherProof } = await proofOf(a, other.id);
    expect(() => verifyFindingPacket(packet, { journal: { proof: otherProof, keys: [signer.publicKey] } })).toThrow(
      /another export or another organization/,
    );
  });

  it('asks the time-stamp authority for a token over each checkpoint, records each attempt and tries again', async () => {
    // The checkpoints signed so far wait for their token; the authority is down for the first attempt of each.
    authority.behaviour = 'unavailable';
    const waiting = await a.admin.query(
      `SELECT count(*)::int AS rows FROM journal_checkpoint_deliveries WHERE tenant_id=ANY($1) AND channel='timestamp' AND state<>'done'`,
      [[a.tenantId, b.tenantId]],
    );
    expect(waiting.rows[0].rows).toBeGreaterThan(1);
    // The workers' queue figures count them as ready.
    const figures = (await workers.query<{ queue: string; ready: string }>('SELECT * FROM ledger_queue_figures()'))
      .rows;
    expect(Number(figures.find((row) => row.queue === 'checkpoint_delivery')!.ready)).toBeGreaterThanOrEqual(
      waiting.rows[0].rows,
    );
    expect(await send()).toBe(waiting.rows[0].rows);
    const failed = await a.admin.query(
      `SELECT attempt,outcome,reason,response FROM journal_checkpoint_attempts WHERE tenant_id=$1 AND channel='timestamp'`,
      [a.tenantId],
    );
    expect(failed.rows.length).toBeGreaterThan(0);
    for (const row of failed.rows)
      expect(row).toMatchObject({
        attempt: 1,
        outcome: 'failed',
        reason: 'The time-stamp authority answered 503',
        response: null,
      });
    authority.behaviour = 'grant';
    expect(await send()).toBe(waiting.rows[0].rows);
    const kept = await a.admin.query<{ checkpoint_id: string; attempt: number; authority: string; response: Buffer }>(
      `SELECT checkpoint_id,attempt,authority,response FROM journal_checkpoint_attempts WHERE tenant_id=$1 AND outcome='kept'`,
      [a.tenantId],
    );
    expect(kept.rows.length).toBe(failed.rows.length);
    for (const row of kept.rows) {
      expect(row).toMatchObject({ attempt: 2, authority: authority.url });
      // What was sent was the digest of the note and nothing else of it; what is kept is the answer byte for byte.
      const note = (await checkpoint(a, row.checkpoint_id)).note;
      expect(row.response.includes(createHash('sha256').update(note, 'utf8').digest())).toBe(true);
    }
    for (const request of authority.requests) expect(request.includes(Buffer.from(ORIGIN))).toBe(false);
    expect(await send()).toBe(0);
    // The proof now carries the token, and the verifier reads what it is about.
    const record = await produce(a);
    await pass(a);
    await send();
    const { proof } = await proofOf(a, record.id);
    expect(proof!.timestamps).toHaveLength(1);
    const download = await a.call(a.operator, 'GET', `/v1/record-productions/${record.id}/content`);
    const verified = verifyRecordProduction(download.rawPayload, { journal: { proof, keys: [signer.publicKey] } });
    expect(verified.checkpoint.timestamps).toMatchObject([
      { status: 'imprint_matches', authority: authority.url, authoritySignature: 'not_checked' },
    ]);
  });

  it('says where the checkpoints stand, lists them, and gives each as a file with its time-stamp tokens', async () => {
    const status = (await a.call(a.operator, 'GET', '/v1/journal')).json() as JournalStatusResponse;
    expect(status).toMatchObject({
      signing: true,
      statement: expect.stringMatching(
        /^The latest checkpoint counts \d+ entries of this organization’s journal, signed at .*own statement\.$/,
      ),
      origin: expect.stringMatching(/^ledger\.example\.org\/journal\/[a-f0-9]{16}$/),
      publicKeySha256: sha256(signer.publicKey),
      problems: [],
    });
    expect(Number(status.entries)).toBe((await leaves(a)).length);
    const listed = (
      await a.call(a.operator, 'GET', '/v1/journal/checkpoints?limit=100')
    ).json() as JournalCheckpointListResponse;
    const stored = await a.admin.query('SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1', [
      a.tenantId,
    ]);
    expect(listed.checkpoints).toHaveLength(stored.rows[0].rows);
    expect(listed.checkpoints[0]).toEqual(status.latest);
    // Newest first, each saying in words where its time-stamp stands; the list leaves the tokens out.
    expect(listed.checkpoints.map((item) => item.signedAt)).toEqual(
      [...listed.checkpoints.map((item) => item.signedAt)].sort().reverse(),
    );
    for (const item of listed.checkpoints) {
      expect(item).toMatchObject({
        version: 'ledger.checkpoint.1',
        publicKeySha256: sha256(signer.publicKey),
        tokens: [],
      });
      expect(item.timestamp).toMatchObject({
        state: 'kept',
        authority: authority.url,
        statement: expect.stringMatching(
          /^Time-stamped by 127\.0\.0\.1:\d+, which states .*does not check its signature\.$/,
        ),
      });
      expect(item.webhook.state).toBe('not_asked');
    }
    const one = (
      await a.call(a.operator, 'GET', `/v1/journal/checkpoints/${status.latest!.id}`)
    ).json() as JournalCheckpointResponse;
    expect(one.checkpoint.tokens).toHaveLength(1);
    expect(
      Buffer.from(one.checkpoint.tokens[0]!.responseBase64, 'base64').includes(
        createHash('sha256').update(one.checkpoint.note, 'utf8').digest(),
      ),
    ).toBe(true);
    // Since a time, oldest first, with tokens: what a person saves.
    const oldest = listed.checkpoints.at(-1)!;
    const since = (
      await a.call(a.operator, 'GET', `/v1/journal/checkpoints?since=${encodeURIComponent(oldest.signedAt)}&limit=100`)
    ).json() as JournalCheckpointListResponse;
    expect(since.checkpoints).toHaveLength(listed.checkpoints.length);
    expect(since.checkpoints.every((item) => item.tokens.length === 1)).toBe(true);
    expect(since.checkpoints.map((item) => item.signedAt)).toEqual(
      [...since.checkpoints.map((item) => item.signedAt)].sort(),
    );
    // The last checkpoint is the one that counts the most entries, not the one whose count sorts last as text, in
    // a journal of more than nine entries. New entries alone make no checkpoint before the interval has passed.
    expect(Number(status.latest!.treeSize)).toBeGreaterThan(9);
    expect(Number(status.latest!.treeSize)).toBe(Math.max(...listed.checkpoints.map((item) => Number(item.treeSize))));
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-11']));
    expect(await pass(a)).toMatchObject({ checkpointId: null, problems: 0 });
    // Another organization reads its own, and never this one's.
    expect((await b.call(b.operator, 'GET', `/v1/journal/checkpoints/${status.latest!.id}`)).statusCode).toBe(404);
    const other = (await b.call(b.operator, 'GET', '/v1/journal')).json() as JournalStatusResponse;
    expect(other.origin).not.toBe(status.origin);
    // The proof of an export says the same about its checkpoint's time-stamp.
    const record = await produce(a);
    await pass(a);
    expect((await proofOf(a, record.id)).timestamp).toMatchObject({
      state: 'waiting',
      statement: 'Waiting for the time-stamp authority.',
    });
    await send();
    expect((await proofOf(a, record.id)).timestamp).toMatchObject({ state: 'kept', authority: authority.url });
  });

  it('posts each checkpoint to the organization’s webhook when an administrator asks, signed like a notice', async () => {
    const set = await a.call(a.actor, 'PUT', '/v1/notices/webhook', {
      url: 'https://hooks.example.org/ledger',
      checkpoints: true,
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().webhook).toMatchObject({ url: 'https://hooks.example.org/ledger', checkpoints: true });
    const secret = set.json().secret as string;
    expect((await a.call(a.actor, 'GET', '/v1/notices/webhook')).json().webhook.checkpoints).toBe(true);
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-8']));
    await produce(a);
    const signed = await checkpoint(a, (await pass(a)).checkpointId!);
    posted.length = 0;
    await send();
    expect(posted).toHaveLength(1);
    const [call] = posted;
    expect(call!.url).toBe('https://hooks.example.org/ledger');
    const body = JSON.parse(call!.body);
    expect(body).toEqual({
      version: 'ledger.checkpoint.1',
      id: signed.id,
      organization: { id: a.tenantId, name: 'Fictional coverage operator' },
      origin: signed.origin,
      treeSize: signed.tree_size,
      rootHash: Buffer.from(signed.root_hash, 'hex').toString('base64'),
      signedAt: signed.signed_at.toISOString(),
      note: signed.note,
      publicKey: signer.publicKey.toString('base64'),
    });
    expect(call!.headers['Ledger-Signature']).toBe(
      `sha256=${createHmac('sha256', secret).update(`${call!.headers['Ledger-Timestamp']}.${call!.body}`).digest('hex')}`,
    );
    const listed = (
      await a.call(a.operator, 'GET', `/v1/journal/checkpoints/${signed.id}`)
    ).json() as JournalCheckpointResponse;
    expect(listed.checkpoint.webhook).toEqual({
      state: 'sent',
      statement: 'Posted to the organization’s webhook.',
      attempts: 1,
    });
    // Set again without the tick, the webhook gets notices only: the next checkpoint is not posted.
    const unset = await a.call(a.actor, 'PUT', '/v1/notices/webhook', { url: 'https://hooks.example.org/ledger' });
    expect(unset.json().webhook.checkpoints).toBe(false);
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-10']));
    await produce(a);
    await pass(a);
    posted.length = 0;
    await send();
    expect(posted).toEqual([]);
  });

  it('keeps checkpoints in a folder of the operator’s own with the client, which checks each against the one before', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ledger-own-folder-'));
    try {
      // Without the keys there is nothing to check a checkpoint against.
      const early = await ledger('checkpoints', 'save', '--folder', folder);
      expect(early.code).not.toBe(0);
      expect(early.err).toMatch(/keys\.txt is not there\. Run "pnpm ledger checkpoints key/);
      const key = await ledger('checkpoints', 'key', '--folder', folder);
      expect(key, key.err).toMatchObject({ code: 0, out: expect.stringMatching(/^Saved 1 public key to /) });
      expect(readFileSync(join(folder, 'keys.txt'), 'utf8')).toContain(
        `Public key (base64): ${signer.publicKey.toString('base64')}`,
      );
      const stored = (
        await a.admin.query('SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1', [a.tenantId])
      ).rows[0].rows;
      const saved = await ledger('checkpoints', 'save', '--folder', folder);
      expect(saved, saved.err).toMatchObject({
        code: 0,
        out: expect.stringMatching(
          new RegExp(`^Saved ${stored} checkpoints; the newest counts \\d+ entries, signed at \\S+; consistent\\.$`),
        ),
      });
      const files = readdirSync(folder).filter((name) => name.startsWith('checkpoint-'));
      expect(files).toHaveLength(stored);
      // Each file is the checkpoint as the API gives it, with its tokens.
      const newest = JSON.parse(readFileSync(join(folder, files.sort().at(-1)!), 'utf8'));
      expect(newest).toMatchObject({
        version: 'ledger.checkpoint.1',
        note: expect.any(String),
        tokens: expect.any(Array),
      });
      // Nothing new: nothing saved, nothing changed.
      const again = await ledger('checkpoints', 'save', '--folder', folder);
      expect(again).toMatchObject({
        code: 0,
        out: expect.stringMatching(/^Saved 0 checkpoints; .*\(already in the folder\); consistent\.$/),
      });
      expect(readdirSync(folder).filter((name) => name.startsWith('checkpoint-'))).toHaveLength(stored);
      // The folder is what the database is checked against.
      const checked = await journalCheck(['--kept', folder, '--checkpoint-key', join(folder, 'keys.txt')]);
      expect(checked, JSON.stringify(checked.result)).toMatchObject({
        status: 0,
        result: { status: 'verified', checkpoints: { kept: stored } },
      });

      // A folder that holds a checkpoint this journal does not extend: signed by the deployment's key, of the same
      // journal, counting entries the journal never had in that form. Nothing is saved after it.
      const other = mkdtempSync(join(tmpdir(), 'ledger-own-folder-'));
      try {
        writeFileSync(join(other, 'keys.txt'), readFileSync(join(folder, 'keys.txt')));
        const origin = (
          await a.admin.query('SELECT origin FROM journal_checkpoints WHERE tenant_id=$1 LIMIT 1', [a.tenantId])
        ).rows[0].origin;
        const note = signCheckpoint(
          { origin, treeSize: 3, rootHash: Buffer.from(sha256('a journal that was rewritten since'), 'hex') },
          { signers: [signer], clockName: `${ORIGIN}/clock`, time: 1_700_000_000 },
        );
        writeFileSync(join(other, 'checkpoint-000000000003-20231114T221320Z.json'), JSON.stringify({ note }));
        const refused = await ledger('checkpoints', 'save', '--folder', other);
        expect(refused.code).not.toBe(0);
        expect(refused.err).toMatch(
          /not consistent: the checkpoint of \d+ entries signed at \S+ does not only add to checkpoint-000000000003-20231114T221320Z\.json/,
        );
        expect(refused.err).toMatch(/Delete and replace nothing/);
        expect(readdirSync(other).filter((name) => name.startsWith('checkpoint-'))).toHaveLength(1);
        // A key that was kept and is no longer published is never dropped from the folder.
        writeFileSync(join(other, 'keys.txt'), `Public key (base64): ${toySigner().publicKey.toString('base64')}\n`);
        const kept = await ledger('checkpoints', 'key', '--folder', other);
        expect(kept.code).not.toBe(0);
        expect(kept.err).toMatch(/no longer publishes, so it was left as it is/);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('serves the public keys without sign-in, and the proof that the journal only grew between two checkpoints', async () => {
    const keys = await app.inject({ method: 'GET', url: '/v1/journal/keys' });
    expect(keys.statusCode, keys.body).toBe(200);
    const document = keys.json() as JournalKeysResponse;
    expect(document).toMatchObject({
      origin: ORIGIN,
      keys: [{ publicKey: signer.publicKey.toString('base64'), sha256: sha256(signer.publicKey), state: 'current' }],
    });
    // It names no organization.
    expect(keys.body).not.toContain(a.tenantId);
    expect(keys.body).not.toContain('Fictional coverage operator');
    const page = await app.inject({ method: 'GET', url: '/v1/journal/keys', headers: { accept: 'text/plain' } });
    expect(page.headers['content-type']).toMatch(/^text\/plain/);
    expect(page.body).toContain(`Public key (base64): ${signer.publicKey.toString('base64')}`);
    expect(page.body).toContain('It is not a witness and adds no independence.');
    const signedIn = await app.inject({ method: 'GET', url: '/v1/journal/consistency?first=1&second=2' });
    expect(signedIn.statusCode).toBe(401);
    const checkpoints = await a.admin.query<{ tree_size: string; root_hash: string }>(
      'SELECT DISTINCT tree_size::text,root_hash FROM journal_checkpoints WHERE tenant_id=$1 ORDER BY 1',
      [a.tenantId],
    );
    const sizes = checkpoints.rows.map((row) => ({
      size: Number(row.tree_size),
      root: Buffer.from(row.root_hash, 'hex'),
    }));
    sizes.sort((left, right) => left.size - right.size);
    const [first, last] = [sizes[0]!, sizes.at(-1)!];
    expect(last.size).toBeGreaterThan(first.size);
    const read = await a.call(a.operator, 'GET', `/v1/journal/consistency?first=${first.size}&second=${last.size}`);
    expect(read.statusCode, read.body).toBe(200);
    const consistency = read.json() as JournalConsistencyResponse;
    expect(
      verifyMerkleConsistency(
        first.size,
        last.size,
        first.root,
        last.root,
        consistency.proof.map((hash) => Buffer.from(hash, 'base64')),
      ),
    ).toBe(true);
    const beyond = await a.call(
      a.operator,
      'GET',
      `/v1/journal/consistency?first=${first.size}&second=${last.size + 1000}`,
    );
    expect(beyond.statusCode).toBe(400);
    expect(beyond.json().error.message).toMatch(/holds \d+ entries/);
  });

  it('carries nothing of a report’s answers, its classification or the report form in a finding packet, a safety export, their journal proofs or a checkpoint', async () => {
    // A report form in force, a report with every question answered, and a classification with a note.
    const words = distinctWords(randomUUID().slice(0, 8));
    const person: AuthContext = {
      id: `${a.tenantId}:classifier`,
      tenantId: a.tenantId,
      name: 'Rowan Example',
      kind: 'human',
      capabilities: classifierCapabilities,
      revision: 1,
    };
    await a.admin.query('INSERT INTO principals(id,tenant_id,name,kind,capabilities) VALUES($1,$2,$3,$4,$5)', [
      person.id,
      person.tenantId,
      person.name,
      'human',
      person.capabilities,
    ]);
    await a.admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [
      sha256(`ledger-dev-${person.id}`),
      person.id,
    ]);
    const send: Send = (method, url, payload, headers) => a.call(person, method, url, payload, headers);
    const filed = await fileClassifiedReport(send, `ledger-dev-${person.id}`, person.id, words);
    const digest = (
      await a.admin.query<{ content_digest: string }>(
        'SELECT content_digest FROM sms_restricted_record_versions WHERE tenant_id=$1 AND record_id=$2',
        [a.tenantId, filed.reportId],
      )
    ).rows[0]!.content_digest;

    // A hazard raised from the report cites it; the hazard promoted from the finding is linked to the report too.
    const cited = await hazardFromReport(send, person.id, filed.reportId, 'Link lost behind the ridge');
    const pilot = `${a.prefix}-PILOT-AVERY`;
    const query = `subjectKind=person&subjectId=${encodeURIComponent(pilot)}&subjectScope=source&sourceId=${a.sourceId}`;
    const found = (
      (await a.call(a.actor, 'GET', `/v1/findings?${query}`)).json() as SubjectFindingListResponse
    ).findings.find((item) => item.ruleId === 'ledger.part107.107.12.b')!;
    const shown = (await send('GET', `/v1/sms/findings/${encodeURIComponent(found.id)}/promotion`)).json();
    const promoted = await send('POST', '/v1/commands', {
      kind: 'sms.record.open',
      record: {
        kind: 'hazard',
        schema: 'sms.hazard.1',
        title: 'Certificate not current',
        ownerId: person.id,
        body: {
          description: 'A fictional hazard raised from a finding.',
          consequence: 'A fictional consequence.',
          source: { kind: 'finding' },
        },
      },
      origin: {
        kind: 'finding',
        findingId: found.id,
        evaluationId: shown.origin.evaluationId,
        expectedDependencyBasis: shown.basis.dependencyBasis,
      },
    });
    expect(promoted.statusCode, promoted.body).toBe(201);
    const promotedId = promoted.json().command.subject.id as string;
    await addLinks(send, promotedId, [{ relation: 'cites', target: { kind: 'sms_record', id: filed.reportId } }]);
    await a.settle();

    // The finding packet, whose hazard cites the report, and a safety export of the hazard raised from the report.
    const issued = await a.call(a.actor, 'POST', '/v1/finding-packets', { findingId: found.id });
    expect(issued.statusCode, issued.body).toBe(201);
    const packet = issued.json().record as FindingPacketRecord;
    const exported = await send('POST', '/v1/sms/exports', { recordId: cited });
    expect(exported.statusCode, exported.body).toBe(201);
    const safety = exported.json().export as { id: string };
    await pass(a);
    const bytes = async (url: string, by = send) => {
      const response = await by('GET', url);
      expect(response.statusCode, `${url}: ${response.body.slice(0, 200)}`).toBe(200);
      return response.body;
    };
    const searched: Record<string, string> = {
      'the finding packet': await bytes(`/v1/finding-packets/${packet.id}/content`),
      'the finding packet’s record': JSON.stringify(packet),
      'the finding packet’s journal proof': await bytes(`/v1/finding-packets/${packet.id}/journal-proof`),
      'the safety export': await bytes(`/v1/sms/exports/${safety.id}/content`),
      'the safety export’s reading copy': await bytes(`/v1/sms/exports/${safety.id}/packet`),
      'the safety export’s journal proof': await bytes(`/v1/sms/exports/${safety.id}/journal-proof`),
      'where the checkpoints stand': await bytes('/v1/journal'),
      'the checkpoints': await bytes('/v1/journal/checkpoints?limit=100'),
    };
    const listed = JSON.parse(searched['the checkpoints']!) as JournalCheckpointListResponse;
    searched['the latest checkpoint'] = await bytes(`/v1/journal/checkpoints/${listed.checkpoints[0]!.id}`);
    // Both proofs are of entries under a signed checkpoint, so they carry journal entries to search.
    for (const proof of ['the finding packet’s journal proof', 'the safety export’s journal proof'])
      expect(JSON.parse(searched[proof]!), proof).toMatchObject({ state: 'ready' });
    expect(wordsFound(words, searched)).toEqual([]);

    // The packet carries the hazard by its opening, which names the finding and not the report: the link to the
    // report was recorded later, on the hazard, and no packet of a finding reads it.
    const carried = JSON.parse(searched['the finding packet']!) as FindingPacket;
    expect(carried.manifest.decisions.hazards.map((hazard) => hazard.recordId)).toContain(promotedId);
    for (const where of ['the finding packet', 'the finding packet’s journal proof'])
      for (const absent of [filed.reportId, filed.formId, digest])
        expect(searched[where], `${where} holds ${absent}`).not.toContain(absent);
    // The safety export carries the report as it always has: its register entry, its version with no title, body or
    // links, and the origin of the hazard that cites it, by id, version and salted digest.
    const bundle = JSON.parse(searched['the safety export']!) as {
      records: Record<string, any>[];
      withheld: unknown[];
    };
    const report = bundle.records.find((record) => record.id === filed.reportId)!;
    expect(report.versions).toEqual([
      expect.objectContaining({ versionNumber: 1, title: null, body: null, links: null, bodyDigest: digest }),
    ]);
    expect(bundle.records.find((record) => record.id === cited)!.origin).toEqual({
      kind: 'report',
      recordId: filed.reportId,
      versionNumber: 1,
      contentDigest: digest,
    });
    expect(bundle.withheld).toEqual([expect.objectContaining({ kind: 'record_body', recordId: filed.reportId })]);
    expect(bundle.records.map((record) => record.kind).sort()).toEqual(['hazard', 'report']);
  });

  it('a deployment with no signing key makes no checkpoints, and every export and read says so', async () => {
    const bare = await createApp({ pool, env: 'test', objectStore: new MemoryObjectStore(), journalCheckpoints: null });
    try {
      await bare.ready();
      expect((await bare.inject({ method: 'GET', url: '/v1/journal/keys' })).json()).toEqual({
        statement: 'No checkpoint: this deployment has no signing key.',
        origin: null,
        keys: [],
      });
      const record = await produce(b);
      const proof = await proofOf(b, record.id);
      expect(proof).toEqual({
        state: 'none',
        statement: 'No checkpoint: this deployment has no signing key.',
        proof: null,
        timestamp: null,
        requestId: expect.any(String),
      });
      const download = await b.call(b.operator, 'GET', `/v1/record-productions/${record.id}/content`);
      const entries = readZip(download.rawPayload, {
        list: [],
        add() {},
        check: (condition: unknown) => Boolean(condition),
      });
      expect(JSON.parse(entries.get('manifest.json')!.toString('utf8')).checkpoint).toEqual({
        state: 'none',
        statement: 'No checkpoint: this deployment has no signing key.',
      });
      expect(entries.get('index.html')!.toString('utf8')).toContain(
        'No checkpoint: this deployment has no signing key.',
      );
      expect(verifyRecordProduction(download.rawPayload)).toMatchObject({
        status: 'internally_consistent',
        checkpoint: { status: 'not_given', statement: 'No checkpoint: this deployment has no signing key.' },
      });
    } finally {
      await bare.close();
      // The deployment of the other tests signs again.
      const again = await createApp({
        pool,
        env: 'test',
        objectStore: new MemoryObjectStore(),
        journalCheckpoints: { origin: ORIGIN, current: signer.publicKey, retired: [] },
      });
      await again.close();
    }
  });

  it('checks the database against checkpoints kept outside, and names the entry that was changed', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ledger-kept-checkpoints-'));
    try {
      await pass(a);
      const kept = await a.admin.query<{ id: string; note: string; tree_size: string }>(
        'SELECT id,note,tree_size::text FROM journal_checkpoints WHERE tenant_id=$1 ORDER BY journal_checkpoints.tree_size',
        [a.tenantId],
      );
      kept.rows.forEach((row, index) => writeFileSync(join(folder, `checkpoint-${index}.txt`), row.note));
      writeFileSync(join(folder, 'keys.txt'), `Public key (base64): ${signer.publicKey.toString('base64')}\n`);
      const args = ['--kept', folder, '--checkpoint-key', join(folder, 'keys.txt')];
      const good = await journalCheck(args);
      expect(good, JSON.stringify(good.result)).toMatchObject({
        status: 0,
        result: { status: 'verified', organizations: 2, checkpoints: { kept: kept.rows.length }, refusedStreams: 0 },
      });
      expect(good.result.tokens).toBeGreaterThan(0);
      expect(good.result.notChecked.join('\n')).toMatch(/openssl ts -verify/);
      // Without a key nothing is claimed about who signed.
      expect((await journalCheck(['--kept', folder])).result.notChecked.join('\n')).toMatch(/No public key was given/);

      // Someone with the owner connection rewrites the last entry of a stream that is under a checkpoint, and chains
      // it again: its envelope, its digest, its entry hash and the stream's head, as the journal's own code would.
      const target = (
        await a.admin.query<{
          id: string;
          stream_id: string;
          sequence: string;
          previous_hash: string;
          immutable_envelope: string;
          name: string;
        }>(
          `SELECT e.id,e.stream_id,e.stream_sequence::text AS sequence,e.previous_hash,e.immutable_envelope,s.name
           FROM journal_events e JOIN streams s ON s.tenant_id=e.tenant_id AND s.id=e.stream_id AND s.sequence=e.stream_sequence
           JOIN journal_leaves l ON l.tenant_id=e.tenant_id AND l.event_id=e.id
           WHERE e.tenant_id=$1 AND e.event_type='observation' ORDER BY l.leaf_index LIMIT 1`,
          [a.tenantId],
        )
      ).rows[0]!;
      const envelope = JSON.parse(target.immutable_envelope);
      envelope.payload = { ...envelope.payload, rewritten: true };
      const rewritten = canonicalize(envelope);
      const digest = sha256(rewritten);
      const hash = entryHash(a.tenantId, target.stream_id, BigInt(target.sequence), target.previous_hash, digest);
      const owner = await a.admin.connect();
      try {
        await owner.query('BEGIN');
        await owner.query('ALTER TABLE journal_events DISABLE TRIGGER immutable_journal');
        await owner.query(
          'UPDATE journal_events SET immutable_envelope=$1,envelope_digest=$2,entry_hash=$3 WHERE tenant_id=$4 AND id=$5',
          [rewritten, digest, hash, a.tenantId, target.id],
        );
        await owner.query('ALTER TABLE journal_events ENABLE TRIGGER immutable_journal');
        await owner.query('UPDATE streams SET head_hash=$1 WHERE tenant_id=$2 AND id=$3', [
          hash,
          a.tenantId,
          target.stream_id,
        ]);
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      } finally {
        owner.release();
      }
      // Every chain recomputes; the check names the entry, because the tree counted another one there.
      const changed = await journalCheck(args);
      expect(changed).toMatchObject({
        status: 1,
        result: {
          status: 'failed',
          code: 'journal_leaf',
          message: expect.stringMatching(/changed after it was counted/),
          firstDisagreement: { organization: a.tenantId, stream: target.name, sequence: target.sequence },
        },
      });
      // No proof can be made for the changed position: a production made now states a head the tree does not hold.
      const record = await produce(a);
      await pass(a);
      const { proof } = await proofOf(a, record.id);
      expect(proof!.notCovered).toEqual([
        expect.objectContaining({
          streamId: target.stream_id,
          sequence: target.sequence,
          entryHash: hash,
          reason: expect.stringMatching(/holds another entry at this position/),
        }),
      ]);
      const download = await a.call(a.operator, 'GET', `/v1/record-productions/${record.id}/content`);
      expect(
        verifyRecordProduction(download.rawPayload, { journal: { proof, keys: [signer.publicKey] } }),
      ).toMatchObject({
        status: 'failed',
        issues: [
          { code: 'checkpoint_position', message: expect.stringMatching(/holds another entry at this position/) },
        ],
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('refuses to add to a stream that no longer follows its last leaf, and to sign over a tree that changed', async () => {
    // The stream rewritten above gets one more entry: its previous hash is the rewritten head, not the leaf's.
    const leavesBefore = (await leaves(a)).length;
    const stream = (
      await a.admin.query<{ id: string; sequence: string; head_hash: string }>(
        `SELECT s.id,s.sequence::text,s.head_hash FROM streams s JOIN journal_leaves l ON l.tenant_id=s.tenant_id AND l.stream_id=s.id
         AND l.stream_sequence=s.sequence WHERE s.tenant_id=$1 AND l.entry_hash<>s.head_hash LIMIT 1`,
        [a.tenantId],
      )
    ).rows[0]!;
    const source = (
      await a.admin.query('SELECT * FROM journal_events WHERE tenant_id=$1 AND stream_id=$2 AND stream_sequence=$3', [
        a.tenantId,
        stream.id,
        stream.sequence,
      ])
    ).rows[0]!;
    const sequence = BigInt(stream.sequence) + 1n;
    const envelope = { ...JSON.parse(source.immutable_envelope), eventId: randomUUID(), sequence: sequence.toString() };
    const digest = sha256(canonicalize(envelope));
    const hash = entryHash(a.tenantId, stream.id, sequence, stream.head_hash, digest);
    await a.admin.query(
      `INSERT INTO journal_events(tenant_id,id,stream_id,stream_sequence,event_type,principal_id,source_id,received_at,payload,
         envelope_digest,previous_hash,entry_hash,encoding_version,immutable_envelope)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        a.tenantId,
        envelope.eventId,
        stream.id,
        sequence.toString(),
        'toy.unprojected',
        source.principal_id,
        null,
        source.received_at,
        source.payload,
        digest,
        stream.head_hash,
        hash,
        source.encoding_version,
        canonicalize(envelope),
      ],
    );
    await a.admin.query('UPDATE streams SET sequence=$1,head_hash=$2 WHERE tenant_id=$3 AND id=$4', [
      sequence.toString(),
      hash,
      a.tenantId,
      stream.id,
    ]);
    const refused = await pass(a);
    expect(refused).toMatchObject({ problems: 1 });
    expect((await leaves(a)).length).toBe(leavesBefore + refused.leaves);
    const problem = await a.admin.query('SELECT kind,detail FROM journal_tree_problems WHERE tenant_id=$1', [
      a.tenantId,
    ]);
    expect(problem.rows).toEqual([
      { kind: 'stream', detail: expect.objectContaining({ streamId: stream.id, sequence: sequence.toString() }) },
    ]);
    // Reported once: the next pass leaves the stream out and writes no second row.
    expect((await pass(a)).problems).toBe(0);

    // The stored tree itself is changed: its highest node no longer gives the head that was signed.
    const node = (
      await a.admin.query<{ level: number; node_index: string }>(
        `SELECT level,node_index::text FROM journal_tree_nodes WHERE tenant_id=$1
           AND (node_index+1)*power(2,level)<=(SELECT max(tree_size) FROM journal_checkpoints WHERE tenant_id=$1)
         ORDER BY level DESC,node_index LIMIT 1`,
        [a.tenantId],
      )
    ).rows[0]!;
    const owner = await a.admin.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE journal_tree_nodes DISABLE TRIGGER immutable_history');
      await owner.query('UPDATE journal_tree_nodes SET hash=$1 WHERE tenant_id=$2 AND level=$3 AND node_index=$4', [
        sha256('a node that was changed'),
        a.tenantId,
        node.level,
        node.node_index,
      ]);
      await owner.query('ALTER TABLE journal_tree_nodes ENABLE TRIGGER immutable_history');
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    } finally {
      owner.release();
    }
    await a.importRecords('person.training', trainingRecords(['JOURNAL-P-7']));
    await produce(a);
    const checkpoints = await a.admin.query(
      'SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1',
      [a.tenantId],
    );
    const unsigned = await pass(a);
    expect(unsigned).toMatchObject({ checkpointId: null, problems: 1 });
    expect(
      (await a.admin.query('SELECT count(*)::int AS rows FROM journal_checkpoints WHERE tenant_id=$1', [a.tenantId]))
        .rows[0].rows,
    ).toBe(checkpoints.rows[0].rows);
    expect(
      (
        await a.admin.query(
          `SELECT detail->>'statement' AS statement FROM journal_tree_problems WHERE tenant_id=$1 AND kind='tree'`,
          [a.tenantId],
        )
      ).rows,
    ).toEqual([{ statement: expect.stringMatching(/no checkpoint is signed over it/) }]);
  });
});
