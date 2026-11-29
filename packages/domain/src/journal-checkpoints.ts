import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  JOURNAL_PROOF_FORMAT,
  JOURNAL_PROOF_MAX_POSITIONS,
  NO_CHECKPOINT_STATEMENT,
  PROOF_FOLLOWS_STATEMENT,
  type CheckpointStatement,
  type JournalCheckpoint,
  type JournalCheckpointQuery,
  type JournalKeysResponse,
  type JournalProof,
  type JournalStatusResponse,
  type JournalTimestampState,
} from '@ledger/contracts';
import {
  INTEGRITY_VERSION,
  ed25519PublicKey,
  ed25519Signer,
  entryHash,
  merkleConsistencyRanges,
  merkleFold,
  merkleInclusionRanges,
  merkleLeafHash,
  merkleNodeHash,
  merkleRangeNodes,
  noteNameProblem,
  signCheckpoint,
  verifyMerkleInclusion,
  type MerkleNode,
  type MerkleRange,
  type NoteSigner,
} from '@ledger/integrity';
import { DomainError, type PoolClient } from '@ledger/persistence';
import { readTimestampResponse, timestampAddressProblem, TimestampUnreadable } from './journal-timestamps.js';

/**
 * Signed checkpoints of the journal (docs/design/journal-checkpoints.md). An organization's entries are counted into
 * one RFC 6962 tree in the order a worker first sees them committed; the leaf is the entry's own hash. Nothing here
 * changes how an entry is written.
 */

// --- What the deployment configures ---

export interface CheckpointKeys {
  /** The deployment's name in every origin, such as ledger.example.org. */
  origin: string;
  /** The 32-byte public key checkpoints are signed with now. */
  current: Buffer;
  /** Every public key the deployment signed with before. */
  retired: Buffer[];
}
export interface CheckpointSigning extends CheckpointKeys {
  /** The current key first; the one it replaces second, only while it is being replaced. */
  signers: NoteSigner[];
  /** How old the last checkpoint must be before growth makes another, in seconds. */
  intervalSeconds: number;
  /** The RFC 3161 authority asked for a token over each checkpoint; null: none is asked. */
  timestampUrl: string | null;
}

const value = (env: NodeJS.ProcessEnv, name: string) => env[name]?.trim() || null;

function rawPublicKey(text: string, name: string): Buffer {
  const raw = Buffer.from(text, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== text)
    throw new Error(`${name} holds a public key that is not 32 bytes in base64, as pnpm checkpoint:key prints it`);
  return raw;
}
/** A signer from the path of a PEM file or from the key as one line, each with the setting it came from. */
function signerFrom(file: [string, string | null], inline?: [string, string | null]): NoteSigner | null {
  const [fileName, path] = file;
  const [inlineName, line] = inline ?? ['', null];
  if (path && line) throw new Error(`Set ${fileName} or ${inlineName}, not both`);
  try {
    if (path) return ed25519Signer(readFileSync(path, 'utf8'));
    if (line) return ed25519Signer(Buffer.from(line, 'base64'));
  } catch {
    throw new Error(
      `${path ? fileName : inlineName} does not hold an Ed25519 private key in PKCS#8 form, as pnpm checkpoint:key prints it`,
    );
  }
  return null;
}

/**
 * The deployment's checkpoint settings, from its environment. Null when it has no signing key and names no public
 * key: it then makes no checkpoints. A key without an origin, or a setting that is not what it should be, refuses the
 * start with a sentence that names the setting.
 */
export function checkpointSettings(
  env: NodeJS.ProcessEnv = process.env,
): (CheckpointKeys & { signing: CheckpointSigning | null }) | null {
  const signer = signerFrom(
    ['LEDGER_CHECKPOINT_KEY_FILE', value(env, 'LEDGER_CHECKPOINT_KEY_FILE')],
    ['LEDGER_CHECKPOINT_KEY', value(env, 'LEDGER_CHECKPOINT_KEY')],
  );
  const previous = signerFrom([
    'LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE',
    value(env, 'LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE'),
  ]);
  const published = value(env, 'LEDGER_CHECKPOINT_PUBLIC_KEY');
  const current = signer?.publicKey ?? (published ? rawPublicKey(published, 'LEDGER_CHECKPOINT_PUBLIC_KEY') : null);
  if (!current) {
    if (previous) throw new Error('LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE is set without the key that replaces it');
    return null;
  }
  if (signer && published && !rawPublicKey(published, 'LEDGER_CHECKPOINT_PUBLIC_KEY').equals(signer.publicKey))
    throw new Error('LEDGER_CHECKPOINT_PUBLIC_KEY is not the public key of the signing key this process was given');
  const origin = value(env, 'LEDGER_CHECKPOINT_ORIGIN');
  if (!origin)
    throw new Error(
      'Journal checkpoints need LEDGER_CHECKPOINT_ORIGIN, the name this deployment signs under, such as ledger.example.org; choose it once and never change it',
    );
  const problem = noteNameProblem(`${origin}/journal/0000000000000000`);
  if (problem || /^[a-z]+:\/\//i.test(origin) || origin.endsWith('/'))
    throw new Error(
      'LEDGER_CHECKPOINT_ORIGIN is a name such as ledger.example.org: no https://, no space or plus sign, no slash at its end',
    );
  const retired = (value(env, 'LEDGER_CHECKPOINT_RETIRED_KEYS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => rawPublicKey(entry, 'LEDGER_CHECKPOINT_RETIRED_KEYS'));
  const minutes = Number(value(env, 'LEDGER_CHECKPOINT_MINUTES') ?? 60);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw new Error('LEDGER_CHECKPOINT_MINUTES is a whole number of minutes from 1 to 1440');
  const timestampUrl = value(env, 'LEDGER_TIMESTAMP_URL');
  const ledgerEnv = env.LEDGER_ENV ?? (env.NODE_ENV === 'production' ? 'staging' : 'local');
  if (timestampUrl) {
    const refused = timestampAddressProblem(timestampUrl, ledgerEnv === 'local' || ledgerEnv === 'test');
    if (refused) throw new Error(`LEDGER_TIMESTAMP_URL: ${refused}`);
  }
  return {
    origin,
    current,
    retired,
    signing: signer
      ? {
          origin,
          current,
          retired,
          signers: previous ? [signer, previous] : [signer],
          intervalSeconds: minutes * 60,
          timestampUrl,
        }
      : null,
  };
}

let configured: CheckpointKeys | null = null;
/** The public keys this process knows the deployment signs with: set once at start from its settings. */
export function configureJournalCheckpoints(keys: CheckpointKeys | null): void {
  configured = keys;
}
export function journalCheckpointKeys(): CheckpointKeys | null {
  return configured;
}

const keySha256 = (key: Uint8Array) => createHash('sha256').update(key).digest('hex');
/** The name the deployment's statement of time is signed under: never the journal's own origin. */
export const clockKeyName = (origin: string) => `${origin}/clock`;

/** The deployment's public keys as the page without sign-in gives them. */
export function journalKeysDocument(keys: CheckpointKeys | null): JournalKeysResponse {
  if (!keys) return { statement: NO_CHECKPOINT_STATEMENT, origin: null, keys: [] };
  const entry = (key: Buffer, state: 'current' | 'retired') => ({
    publicKey: key.toString('base64'),
    sha256: keySha256(key),
    pem: String(ed25519PublicKey(key).export({ format: 'pem', type: 'spki' })),
    state,
  });
  return {
    statement:
      'This deployment signs checkpoints of each organization’s journal with the current key. Keep these keys somewhere this deployment cannot write: a checkpoint is checked against a key you already hold.',
    origin: keys.origin,
    keys: [entry(keys.current, 'current'), ...keys.retired.map((key) => entry(key, 'retired'))],
  };
}

// --- The stored tree ---

const hex = (hash: Uint8Array) => Buffer.from(hash).toString('hex');
const nodeKey = (node: MerkleNode) => `${node.level}:${node.index}`;

/** The hashes of complete subtrees: a leaf's from its entry hash, a higher node's from the stored nodes. */
async function nodeHashes(client: PoolClient, tenantId: string, nodes: readonly MerkleNode[]) {
  const found = new Map<string, Buffer>();
  const leaves = [...new Set(nodes.filter((node) => node.level === 0).map((node) => node.index))];
  const inner = nodes.filter((node) => node.level > 0);
  if (leaves.length)
    for (const row of (
      await client.query<{ leaf_index: string; entry_hash: string }>(
        'SELECT leaf_index::text,entry_hash FROM journal_leaves WHERE tenant_id=$1 AND leaf_index=ANY($2::bigint[])',
        [tenantId, leaves],
      )
    ).rows)
      found.set(`0:${row.leaf_index}`, merkleLeafHash(Buffer.from(row.entry_hash, 'hex')));
  if (inner.length)
    for (const row of (
      await client.query<{ level: number; node_index: string; hash: string }>(
        `SELECT n.level,n.node_index::text,n.hash FROM journal_tree_nodes n
         JOIN unnest($2::smallint[],$3::bigint[]) AS wanted(level,node_index)
           ON wanted.level=n.level AND wanted.node_index=n.node_index
         WHERE n.tenant_id=$1`,
        [tenantId, inner.map((node) => node.level), inner.map((node) => node.index)],
      )
    ).rows)
      found.set(`${row.level}:${row.node_index}`, Buffer.from(row.hash, 'hex'));
  for (const node of nodes)
    if (!found.has(nodeKey(node)))
      throw new DomainError(409, 'journal_tree_incomplete', 'The journal’s stored tree lacks a hash it should hold', {
        level: node.level,
        index: node.index,
      });
  return found;
}

/** The hash of each range, folded from the stored complete subtrees; one read for all of them. */
async function rangeHashes(client: PoolClient, tenantId: string, ranges: readonly MerkleRange[]): Promise<Buffer[]> {
  const pieces = ranges.map((range) => merkleRangeNodes(range));
  const found = await nodeHashes(client, tenantId, pieces.flat());
  return pieces.map((nodes) => merkleFold(nodes.map((node) => found.get(nodeKey(node))!)));
}

/** How many entries the organization's tree holds. */
export async function journalTreeSize(client: PoolClient, tenantId: string): Promise<number> {
  const row = (
    await client.query<{ size: string }>(
      'SELECT COALESCE(max(leaf_index)+1,0)::text AS size FROM journal_leaves WHERE tenant_id=$1',
      [tenantId],
    )
  ).rows[0]!;
  return Number(row.size);
}

/** The tree's root at a size it has reached. */
export async function journalTreeRoot(client: PoolClient, tenantId: string, size: number): Promise<Buffer> {
  return (await rangeHashes(client, tenantId, [[0, size]]))[0]!;
}

/** Adds leaves at the end of a tree of a size, storing every subtree they complete. */
async function appendLeaves(
  client: PoolClient,
  tenantId: string,
  size: number,
  leaves: readonly { eventId: string; streamId: string; sequence: string; entryHash: string }[],
): Promise<void> {
  if (!leaves.length) return;
  const known = await nodeHashes(client, tenantId, merkleRangeNodes([0, size]));
  const made: { level: number; index: number; hash: string }[] = [];
  leaves.forEach((leaf, offset) => {
    let index = size + offset;
    let level = 0;
    let hash = merkleLeafHash(Buffer.from(leaf.entryHash, 'hex'));
    known.set(`0:${index}`, hash);
    while (index % 2 === 1) {
      hash = merkleNodeHash(known.get(`${level}:${index - 1}`)!, hash);
      level += 1;
      index = (index - 1) / 2;
      known.set(`${level}:${index}`, hash);
      made.push({ level, index, hash: hex(hash) });
    }
  });
  await client.query(
    `INSERT INTO journal_leaves(tenant_id,leaf_index,event_id,stream_id,stream_sequence,entry_hash)
     SELECT $1,l.leaf_index,l.event_id,l.stream_id,l.stream_sequence,l.entry_hash
     FROM unnest($2::bigint[],$3::text[],$4::text[],$5::bigint[],$6::text[])
       AS l(leaf_index,event_id,stream_id,stream_sequence,entry_hash)`,
    [
      tenantId,
      leaves.map((_, offset) => size + offset),
      leaves.map((leaf) => leaf.eventId),
      leaves.map((leaf) => leaf.streamId),
      leaves.map((leaf) => leaf.sequence),
      leaves.map((leaf) => leaf.entryHash),
    ],
  );
  if (made.length)
    await client.query(
      `INSERT INTO journal_tree_nodes(tenant_id,level,node_index,hash)
       SELECT $1,n.level,n.node_index,n.hash FROM unnest($2::smallint[],$3::bigint[],$4::text[]) AS n(level,node_index,hash)`,
      [tenantId, made.map((node) => node.level), made.map((node) => node.index), made.map((node) => node.hash)],
    );
}

// --- The pass ---

export interface JournalPassOptions {
  signing: CheckpointSigning;
  /** The most entries one pass takes in. */
  batch?: number;
  /** How old the last checkpoint must be before an export's request makes another, in seconds. */
  askedSeconds?: number;
  /** How old the last checkpoint must be before one is made with nothing appended, in seconds. */
  idleSeconds?: number;
}
export interface JournalPassResult {
  /** Entries added to the tree. */
  leaves: number;
  /** Whether the pass stopped at its bound and has more to take in. */
  more: boolean;
  /** The checkpoint it signed, if it signed one. */
  checkpointId: string | null;
  /** Refusals it recorded for the first time. */
  problems: number;
  /** When the next pass is due without being asked, and from when an asked one may run. */
  nextAt: Date;
  askedFrom: Date;
}

export const JOURNAL_PASS_BATCH = 2000;
export const JOURNAL_ASKED_SECONDS = 60;
export const JOURNAL_IDLE_SECONDS = 86_400;

interface Candidate {
  id: string;
  stream_id: string;
  sequence: string;
  previous_hash: string;
  entry_hash: string;
  envelope_digest: string;
  encoding_version: string;
  envelope_kept: boolean | null;
  last_sequence: string | null;
  last_hash: string | null;
}
interface CheckpointRow {
  id: string;
  tree_size: string;
  root_hash: string;
  origin: string;
  note: string;
  signed_at: Date;
  public_key: string;
}

// One statement, so one snapshot: an entry n+1 of a stream commits only after entry n, so no stream shows a gap.
const CANDIDATES = `SELECT e.id,e.stream_id,e.stream_sequence::text AS sequence,e.previous_hash,e.entry_hash,
  e.envelope_digest,e.encoding_version,
  encode(sha256(convert_to(e.immutable_envelope,'UTF8')),'hex')=e.envelope_digest AS envelope_kept,
  c.stream_sequence::text AS last_sequence,c.entry_hash AS last_hash
 FROM streams s
 LEFT JOIN LATERAL (SELECT l.stream_sequence,l.entry_hash FROM journal_leaves l
   WHERE l.tenant_id=s.tenant_id AND l.stream_id=s.id ORDER BY l.stream_sequence DESC LIMIT 1) c ON true
 JOIN journal_events e ON e.tenant_id=s.tenant_id AND e.stream_id=s.id
   AND e.stream_sequence>COALESCE(c.stream_sequence,0)
 WHERE s.tenant_id=$1 AND s.sequence>COALESCE(c.stream_sequence,0)
   AND NOT EXISTS(SELECT 1 FROM journal_tree_problems p WHERE p.tenant_id=s.tenant_id AND p.key='stream:'||s.id)
 ORDER BY e.stream_id COLLATE "C",e.stream_sequence LIMIT $2`;

async function recordProblem(
  client: PoolClient,
  tenantId: string,
  key: string,
  kind: 'stream' | 'tree' | 'origin',
  detail: Record<string, unknown>,
): Promise<number> {
  const written = await client.query(
    `INSERT INTO journal_tree_problems(id,tenant_id,key,kind,detail) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(tenant_id,key) DO NOTHING`,
    [randomUUID(), tenantId, key, kind, detail],
  );
  return written.rowCount ?? 0;
}

// The order is by the column, named with its table: a bare tree_size would be the text the query selects, and text
// orders 8 after 24.
const latestCheckpoint = `SELECT id,tree_size::text,root_hash,origin,note,signed_at,public_key FROM journal_checkpoints
  WHERE tenant_id=$1 ORDER BY journal_checkpoints.tree_size DESC,signed_at DESC,id DESC LIMIT 1`;

/**
 * One pass over an organization's journal, inside the caller's transaction and under its lease: takes in the entries
 * the tree does not hold yet, each checked against its stream's last leaf, and signs a checkpoint when one is due.
 */
export async function runJournalPass(
  client: PoolClient,
  tenantId: string,
  options: JournalPassOptions,
): Promise<JournalPassResult> {
  const { signing } = options;
  const batch = options.batch ?? JOURNAL_PASS_BATCH;
  const askedSeconds = options.askedSeconds ?? JOURNAL_ASKED_SECONDS;
  const idleSeconds = options.idleSeconds ?? JOURNAL_IDLE_SECONDS;
  const requests = (
    await client.query<{ id: string }>('SELECT id FROM journal_checkpoint_requests WHERE tenant_id=$1', [tenantId])
  ).rows.map((row) => row.id);
  const tree = (
    await client.query<{ journal_id: string }>('SELECT journal_id FROM journal_trees WHERE tenant_id=$1', [tenantId])
  ).rows[0];
  if (!tree) throw new DomainError(409, 'journal_tree_missing', 'The organization has no journal tree yet');
  const size = await journalTreeSize(client, tenantId);
  const candidates = (await client.query<Candidate>(CANDIDATES, [tenantId, batch])).rows;
  let problems = 0;
  const taken: { eventId: string; streamId: string; sequence: string; entryHash: string }[] = [];
  const last = new Map<string, { sequence: bigint; hash: string } | 'refused'>();
  for (const entry of candidates) {
    const before =
      last.get(entry.stream_id) ??
      ({ sequence: BigInt(entry.last_sequence ?? 0), hash: entry.last_hash ?? '' } as const);
    if (before === 'refused') continue;
    const sequence = BigInt(entry.sequence);
    const follows =
      sequence === before.sequence + 1n &&
      entry.previous_hash === before.hash &&
      entry.encoding_version === INTEGRITY_VERSION &&
      entry.envelope_kept === true &&
      entryHash(tenantId, entry.stream_id, sequence, entry.previous_hash, entry.envelope_digest) === entry.entry_hash;
    if (!follows) {
      last.set(entry.stream_id, 'refused');
      problems += await recordProblem(client, tenantId, `stream:${entry.stream_id}`, 'stream', {
        streamId: entry.stream_id,
        sequence: entry.sequence,
        eventId: entry.id,
        statement:
          'This entry does not follow the last entry of its stream that the tree holds, or does not recompute; the stream’s entries from here on are not added to the tree.',
      });
      continue;
    }
    last.set(entry.stream_id, { sequence, hash: entry.entry_hash });
    taken.push({ eventId: entry.id, streamId: entry.stream_id, sequence: entry.sequence, entryHash: entry.entry_hash });
  }
  await appendLeaves(client, tenantId, size, taken);
  const grownTo = size + taken.length;
  const more = candidates.length >= batch;
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const previous = (await client.query<CheckpointRow>(latestCheckpoint, [tenantId])).rows[0];
  const age = previous ? (now.getTime() - previous.signed_at.getTime()) / 1000 : Infinity;
  const grown = !previous || grownTo > Number(previous.tree_size);
  const cause =
    more || grownTo === 0
      ? null
      : grown && requests.length && age >= askedSeconds
        ? 'export'
        : grown && age >= signing.intervalSeconds
          ? 'interval'
          : !grown && age >= idleSeconds
            ? 'idle'
            : null;
  let checkpointId: string | null = null;
  let signedAt = previous?.signed_at ?? null;
  if (cause) {
    const origin = `${signing.origin}/journal/${tree.journal_id}`;
    if (previous && previous.origin !== origin)
      problems += await recordProblem(client, tenantId, `origin:${origin}`, 'origin', {
        signedBefore: previous.origin,
        configured: origin,
        statement:
          'LEDGER_CHECKPOINT_ORIGIN is not the name this journal’s earlier checkpoints were signed under; no checkpoint is signed under another name.',
      });
    else if (
      previous &&
      (grownTo < Number(previous.tree_size) ||
        hex(await journalTreeRoot(client, tenantId, Number(previous.tree_size))) !== previous.root_hash)
    )
      problems += await recordProblem(client, tenantId, `tree:${previous.id}`, 'tree', {
        checkpointId: previous.id,
        treeSize: previous.tree_size,
        statement:
          'The stored tree no longer gives the head of the last checkpoint this deployment signed; no checkpoint is signed over it.',
      });
    else {
      const rootHash = await journalTreeRoot(client, tenantId, grownTo);
      // A statement of time never goes back: a later checkpoint states a time no earlier than the one before it.
      const time = Math.max(Math.floor(now.getTime() / 1000), previous ? previous.signed_at.getTime() / 1000 : 0);
      const note = signCheckpoint(
        { origin, treeSize: grownTo, rootHash },
        { signers: signing.signers, clockName: clockKeyName(signing.origin), time },
      );
      checkpointId = randomUUID();
      signedAt = new Date(time * 1000);
      await client.query(
        `INSERT INTO journal_checkpoints(id,tenant_id,tree_size,root_hash,origin,note,signed_at,public_key,cause)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          checkpointId,
          tenantId,
          grownTo,
          hex(rootHash),
          origin,
          note,
          signedAt,
          signing.current.toString('base64'),
          cause,
        ],
      );
      const channels = [
        ...(signing.timestampUrl ? ['timestamp'] : []),
        ...((await client.query('SELECT 1 FROM notice_webhooks WHERE tenant_id=$1 AND checkpoints', [tenantId]))
          .rowCount
          ? ['webhook']
          : []),
      ];
      for (const channel of channels)
        await client.query(
          'INSERT INTO journal_checkpoint_deliveries(tenant_id,checkpoint_id,channel) VALUES($1,$2,$3)',
          [tenantId, checkpointId, channel],
        );
    }
  }
  // A request is served once a checkpoint covers what was committed before the pass read it: the one just signed,
  // or the last one when nothing was appended since.
  if (requests.length && !more && (checkpointId || !grown))
    await client.query('DELETE FROM journal_checkpoint_requests WHERE tenant_id=$1 AND id=ANY($2::text[])', [
      tenantId,
      requests,
    ]);
  // The next pass comes when the last checkpoint is an interval old; a pass that could not sign waits a whole one.
  const interval = signing.intervalSeconds * 1000;
  const due = signedAt ? signedAt.getTime() + interval : 0;
  return {
    leaves: taken.length,
    more,
    checkpointId,
    problems,
    nextAt: more ? now : new Date(due > now.getTime() ? due : now.getTime() + interval),
    askedFrom: new Date(signedAt ? signedAt.getTime() + askedSeconds * 1000 : now.getTime()),
  };
}

// --- What an export says, and its proof ---

/** Where the organization's checkpoints stand now, as an export's manifest states it. */
export async function checkpointStatement(client: PoolClient, tenantId: string): Promise<CheckpointStatement> {
  const keys = journalCheckpointKeys();
  if (!keys) return { state: 'none', statement: NO_CHECKPOINT_STATEMENT };
  const tree = (
    await client.query<{ journal_id: string }>('SELECT journal_id FROM journal_trees WHERE tenant_id=$1', [tenantId])
  ).rows[0];
  const latest = (await client.query<CheckpointRow>(latestCheckpoint, [tenantId])).rows[0];
  return {
    state: 'proof_follows',
    origin: tree ? `${keys.origin}/journal/${tree.journal_id}` : null,
    publicKeySha256: keySha256(keys.current),
    latest: latest?.note ?? null,
    statement: PROOF_FOLLOWS_STATEMENT,
  };
}

/** Asks for a checkpoint that covers what this transaction records; the last statement of a command that exports. */
export async function requestJournalCheckpoint(client: PoolClient, tenantId: string): Promise<void> {
  if (!journalCheckpointKeys()) return;
  await client.query('INSERT INTO journal_checkpoint_requests(tenant_id,id) VALUES($1,$2) ON CONFLICT DO NOTHING', [
    tenantId,
    randomUUID(),
  ]);
}

/** A journal position an export states: a stream, a sequence in it, and the entry hash there. */
export interface StatedPosition {
  streamId: string;
  sequence: string;
  entryHash: string;
}
export interface JournalProofSubject {
  export: { format: string; id: string; manifestDigest: string };
  /** The journal entry that records the export's issue, when it has one. */
  issueEventId: string | null;
  positions: readonly StatedPosition[];
}
export type JournalProofAnswer =
  | { state: 'ready'; statement: string; proof: JournalProof; timestamp: JournalTimestampState }
  | { state: 'waiting' | 'none'; statement: string; proof: null; timestamp: null };

interface LeafRow {
  leaf_index: string;
  event_id: string;
  stream_id: string;
  sequence: string;
  entry_hash: string;
  previous_hash: string;
  envelope_digest: string;
  immutable_envelope: string | null;
}
const LEAF = `SELECT l.leaf_index::text,l.event_id,l.stream_id,l.stream_sequence::text AS sequence,l.entry_hash,
  e.previous_hash,e.envelope_digest,e.immutable_envelope
  FROM journal_leaves l JOIN journal_events e ON e.tenant_id=l.tenant_id AND e.id=l.event_id`;

const WAITING = 'No checkpoint covers this export yet. One is made within about a minute of an export; ask again then.';

/**
 * The proof for an export, from what is stored: the first checkpoint that covers its issue entry and every position
 * it states, with the audit path of each. The same export gets the same proof whenever it is asked for, with whatever
 * time-stamps have been kept by then.
 */
export async function journalProof(
  client: PoolClient,
  tenantId: string,
  subject: JournalProofSubject,
): Promise<JournalProofAnswer> {
  if (!journalCheckpointKeys())
    return { state: 'none', statement: NO_CHECKPOINT_STATEMENT, proof: null, timestamp: null };
  if (subject.positions.length > JOURNAL_PROOF_MAX_POSITIONS)
    throw new DomainError(
      413,
      'journal_proof_too_large',
      'The export states more journal positions than one proof holds',
    );
  const issue = subject.issueEventId
    ? (await client.query<LeafRow>(`${LEAF} WHERE l.tenant_id=$1 AND l.event_id=$2`, [tenantId, subject.issueEventId]))
        .rows[0]
    : undefined;
  if (subject.issueEventId && !issue) return { state: 'waiting', statement: WAITING, proof: null, timestamp: null };
  const stated = subject.positions.filter((position) => BigInt(position.sequence) > 0n);
  const leaves = stated.length
    ? (
        await client.query<LeafRow>(
          `${LEAF} JOIN unnest($2::text[],$3::bigint[]) AS wanted(stream_id,stream_sequence)
             ON wanted.stream_id=l.stream_id AND wanted.stream_sequence=l.stream_sequence
           WHERE l.tenant_id=$1`,
          [tenantId, stated.map((position) => position.streamId), stated.map((position) => position.sequence)],
        )
      ).rows
    : [];
  const byPosition = new Map(leaves.map((leaf) => [`${leaf.stream_id}\u0000${leaf.sequence}`, leaf]));
  const refused = new Set(
    (
      await client.query<{ key: string }>(
        "SELECT key FROM journal_tree_problems WHERE tenant_id=$1 AND kind='stream'",
        [tenantId],
      )
    ).rows.map((row) => row.key.slice('stream:'.length)),
  );
  const covered: LeafRow[] = [];
  const notCovered: JournalProof['notCovered'] = [];
  for (const position of stated) {
    const leaf = byPosition.get(`${position.streamId}\u0000${position.sequence}`);
    if (leaf && leaf.entry_hash === position.entryHash) covered.push(leaf);
    else if (leaf)
      notCovered.push({
        ...position,
        reason: 'The journal’s tree holds another entry at this position of the stream than the one the export states.',
      });
    else if (refused.has(position.streamId))
      notCovered.push({
        ...position,
        reason: 'The stream’s entries were refused by the tree: one of them did not follow the entry before it.',
      });
    else return { state: 'waiting', statement: WAITING, proof: null, timestamp: null };
  }
  const highest = [...covered, ...(issue ? [issue] : [])].reduce(
    (most, leaf) => Math.max(most, Number(leaf.leaf_index)),
    -1,
  );
  const checkpoint =
    highest < 0
      ? undefined
      : (
          await client.query<CheckpointRow>(
            `SELECT id,tree_size::text,root_hash,origin,note,signed_at,public_key FROM journal_checkpoints
             WHERE tenant_id=$1 AND tree_size>$2 ORDER BY journal_checkpoints.tree_size,signed_at,id LIMIT 1`,
            [tenantId, highest],
          )
        ).rows[0];
  if (!checkpoint) return { state: 'waiting', statement: WAITING, proof: null, timestamp: null };
  const treeSize = Number(checkpoint.tree_size);
  const proved = [...(issue ? [issue] : []), ...covered];
  const paths = proved.map((leaf) => merkleInclusionRanges(Number(leaf.leaf_index), treeSize));
  const hashes = await rangeHashes(client, tenantId, paths.flat());
  let at = 0;
  const root = Buffer.from(checkpoint.root_hash, 'hex');
  const inclusion = paths.map((path, index) => {
    const audit = path.map(() => hashes[at++]!);
    // A proof that would not verify is never given: the stored tree no longer gives the head that was signed.
    const leaf = proved[index]!;
    if (
      !verifyMerkleInclusion(
        Number(leaf.leaf_index),
        treeSize,
        merkleLeafHash(Buffer.from(leaf.entry_hash, 'hex')),
        audit,
        root,
      )
    )
      throw new DomainError(
        409,
        'journal_tree_inconsistent',
        'The journal’s stored tree no longer gives the head of the checkpoint that covers this export; no proof can be made from it',
      );
    return audit.map((hash) => hash.toString('base64'));
  });
  const kept = await client.query<{ authority: string; attempted_at: Date; response: Buffer }>(
    `SELECT authority,attempted_at,response FROM journal_checkpoint_attempts
     WHERE tenant_id=$1 AND checkpoint_id=$2 AND channel='timestamp' AND outcome='kept' ORDER BY attempted_at,id`,
    [tenantId, checkpoint.id],
  );
  if (issue && !issue.immutable_envelope)
    throw new DomainError(409, 'historical_envelope_unavailable', 'The issue entry’s original envelope was not kept');
  const proof: JournalProof = {
    format: JOURNAL_PROOF_FORMAT,
    tenantId,
    export: subject.export,
    checkpoint: {
      note: checkpoint.note,
      treeSize: checkpoint.tree_size,
      rootHash: Buffer.from(checkpoint.root_hash, 'hex').toString('base64'),
      signedAt: checkpoint.signed_at.toISOString(),
    },
    issue: issue
      ? {
          canonicalEnvelope: issue.immutable_envelope!,
          previousHash: issue.previous_hash,
          entryHash: issue.entry_hash,
          leafIndex: issue.leaf_index,
          inclusion: inclusion[0]!,
        }
      : null,
    positions: covered.map((leaf, index) => ({
      streamId: leaf.stream_id,
      sequence: leaf.sequence,
      previousHash: leaf.previous_hash,
      envelopeDigest: leaf.envelope_digest,
      entryHash: leaf.entry_hash,
      leafIndex: leaf.leaf_index,
      inclusion: inclusion[index + (issue ? 1 : 0)]!,
    })),
    notCovered,
    timestamps: kept.rows.map((row) => ({
      authority: row.authority,
      receivedAt: row.attempted_at.toISOString(),
      responseBase64: row.response.toString('base64'),
    })),
  };
  return {
    state: 'ready',
    statement: `Under the checkpoint of ${checkpoint.tree_size} ${treeSize === 1 ? 'entry' : 'entries'} signed at ${proof.checkpoint.signedAt}.`,
    proof,
    timestamp: (await deliveryStates(client, tenantId, [checkpoint.id])).get(checkpoint.id)!.timestamp,
  };
}

// --- Checkpoints as a person reads and keeps them ---

interface AttemptRow {
  checkpoint_id: string;
  channel: 'timestamp' | 'webhook';
  attempt: number;
  outcome: 'kept' | 'sent' | 'failed' | 'given_up';
  reason: string | null;
  authority: string | null;
  attempted_at: Date;
  response: Buffer | null;
}
type DeliveryStates = Pick<JournalCheckpoint, 'timestamp' | 'webhook' | 'tokens'>;

const times = (count: number) => `${count} ${count === 1 ? 'time' : 'times'}`;
const hostOf = (address: string) => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

/** A kept reason as the end of a statement: its own sentence, closed with a full stop whatever was kept. */
export function whyWords(reason: string | null): string {
  const words = reason?.trim();
  return words ? ` ${/[.!?]$/.test(words) ? words : `${words}.`}` : '';
}

/** Where each checkpoint's time-stamp and webhook post stand, from its queue rows and its attempts. */
async function deliveryStates(
  client: PoolClient,
  tenantId: string,
  checkpointIds: readonly string[],
): Promise<Map<string, DeliveryStates>> {
  const queued = await client.query<{ checkpoint_id: string; channel: string }>(
    'SELECT checkpoint_id,channel FROM journal_checkpoint_deliveries WHERE tenant_id=$1 AND checkpoint_id=ANY($2::text[])',
    [tenantId, checkpointIds],
  );
  const attempts = await client.query<AttemptRow>(
    `SELECT checkpoint_id,channel,attempt,outcome,reason,authority,attempted_at,response FROM journal_checkpoint_attempts
     WHERE tenant_id=$1 AND checkpoint_id=ANY($2::text[]) ORDER BY attempt`,
    [tenantId, checkpointIds],
  );
  const states = new Map<string, DeliveryStates>();
  for (const id of checkpointIds) {
    const of = (channel: string) => ({
      asked: queued.rows.some((row) => row.checkpoint_id === id && row.channel === channel),
      attempts: attempts.rows.filter((row) => row.checkpoint_id === id && row.channel === channel),
    });
    const stamp = of('timestamp');
    const post = of('webhook');
    const kept = stamp.attempts.filter((row) => row.outcome === 'kept' && row.response && row.authority);
    const lastStamp = stamp.attempts.at(-1);
    const lastPost = post.attempts.at(-1);
    let timestamp: JournalTimestampState;
    if (kept.length) {
      let time: string | null = null;
      try {
        time = readTimestampResponse(kept[0]!.response!).time.toISOString();
      } catch (error) {
        if (!(error instanceof TimestampUnreadable)) throw error;
      }
      timestamp = {
        state: 'kept',
        statement: `Time-stamped by ${hostOf(kept[0]!.authority!)}${time ? `, which states ${time}` : ''}. Ledger keeps the authority’s token as it arrived and does not check its signature.`,
        authority: kept[0]!.authority,
        time,
        attempts: stamp.attempts.length,
      };
    } else if (!stamp.asked)
      timestamp = {
        state: 'not_asked',
        statement: 'Not time-stamped: no time-stamp authority was configured when this checkpoint was signed.',
        authority: null,
        time: null,
        attempts: 0,
      };
    else if (lastStamp?.outcome === 'given_up')
      timestamp = {
        state: 'given_up',
        statement: `Not time-stamped: the time-stamp authority was asked ${times(stamp.attempts.length)} and gave no token.${whyWords(lastStamp.reason)}`,
        authority: null,
        time: null,
        attempts: stamp.attempts.length,
      };
    else
      timestamp = {
        state: 'waiting',
        statement: lastStamp
          ? `Waiting for the time-stamp authority: asked ${times(stamp.attempts.length)}, and it is asked again.${whyWords(lastStamp.reason)}`
          : 'Waiting for the time-stamp authority.',
        authority: null,
        time: null,
        attempts: stamp.attempts.length,
      };
    const webhook: JournalCheckpoint['webhook'] = !post.asked
      ? {
          state: 'not_asked',
          statement: 'Not posted: the organization’s webhook did not take checkpoints when this one was signed.',
          attempts: 0,
        }
      : lastPost?.outcome === 'sent'
        ? { state: 'sent', statement: 'Posted to the organization’s webhook.', attempts: post.attempts.length }
        : lastPost?.outcome === 'given_up'
          ? {
              state: 'given_up',
              statement: `Not posted: tried ${times(post.attempts.length)}.${whyWords(lastPost.reason)}`,
              attempts: post.attempts.length,
            }
          : {
              state: 'waiting',
              statement: lastPost
                ? `Waiting to be posted: tried ${times(post.attempts.length)}.${whyWords(lastPost.reason)}`
                : 'Waiting to be posted to the organization’s webhook.',
              attempts: post.attempts.length,
            };
    states.set(id, {
      timestamp,
      webhook,
      tokens: kept.map((row) => ({
        authority: row.authority!,
        receivedAt: row.attempted_at.toISOString(),
        responseBase64: row.response!.toString('base64'),
      })),
    });
  }
  return states;
}

interface CheckpointRead extends CheckpointRow {
  cause: JournalCheckpoint['cause'];
}
const CHECKPOINT = `SELECT id,tree_size::text,root_hash,origin,note,signed_at,public_key,cause FROM journal_checkpoints`;

async function checkpointFiles(
  client: PoolClient,
  tenantId: string,
  rows: readonly CheckpointRead[],
  withTokens: boolean,
): Promise<JournalCheckpoint[]> {
  const states = await deliveryStates(
    client,
    tenantId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const state = states.get(row.id)!;
    return {
      version: 'ledger.checkpoint.1',
      id: row.id,
      origin: row.origin,
      treeSize: row.tree_size,
      rootHash: Buffer.from(row.root_hash, 'hex').toString('base64'),
      signedAt: row.signed_at.toISOString(),
      cause: row.cause,
      note: row.note,
      publicKeySha256: keySha256(Buffer.from(row.public_key, 'base64')),
      timestamp: state.timestamp,
      webhook: state.webhook,
      tokens: withTokens ? state.tokens : [],
    };
  });
}

/** The organization's checkpoints: the newest first, or with `since` those signed at or after a time, oldest first. */
export async function listJournalCheckpoints(
  client: PoolClient,
  tenantId: string,
  query: JournalCheckpointQuery,
): Promise<{ checkpoints: JournalCheckpoint[]; hasMore: boolean }> {
  const limit = query.limit ?? 20;
  const rows = (
    query.since
      ? await client.query<CheckpointRead>(
          `${CHECKPOINT} WHERE tenant_id=$1 AND signed_at>=$2 ORDER BY signed_at,journal_checkpoints.tree_size,id LIMIT $3`,
          [tenantId, query.since, limit + 1],
        )
      : await client.query<CheckpointRead>(
          `${CHECKPOINT} WHERE tenant_id=$1 ORDER BY signed_at DESC,journal_checkpoints.tree_size DESC,id DESC LIMIT $2`,
          [tenantId, limit + 1],
        )
  ).rows;
  // Read in order, the tokens come with each: this is what a person saves somewhere the deployment cannot write.
  return {
    checkpoints: await checkpointFiles(client, tenantId, rows.slice(0, limit), Boolean(query.since)),
    hasMore: rows.length > limit,
  };
}

/** One checkpoint as a file to keep, with every time-stamp token kept for it. */
export async function getJournalCheckpoint(
  client: PoolClient,
  tenantId: string,
  id: string,
): Promise<JournalCheckpoint> {
  const rows = (await client.query<CheckpointRead>(`${CHECKPOINT} WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows;
  if (!rows.length)
    throw new DomainError(404, 'journal_checkpoint_not_found', 'The checkpoint was not found within your scope');
  return (await checkpointFiles(client, tenantId, rows, true))[0]!;
}

/** Where the signed checkpoints of the organization's journal stand, for the panel a person reads. */
export async function journalStatus(
  client: PoolClient,
  tenantId: string,
): Promise<Omit<JournalStatusResponse, 'requestId'>> {
  const keys = journalCheckpointKeys();
  const tree = (
    await client.query<{ journal_id: string }>('SELECT journal_id FROM journal_trees WHERE tenant_id=$1', [tenantId])
  ).rows[0];
  const { checkpoints } = await listJournalCheckpoints(client, tenantId, { limit: 1 });
  const latest = checkpoints[0] ?? null;
  const problems = await client.query<{
    kind: 'stream' | 'tree' | 'origin';
    found_at: Date;
    detail: { statement?: string };
  }>('SELECT kind,found_at,detail FROM journal_tree_problems WHERE tenant_id=$1 ORDER BY found_at DESC,id LIMIT 50', [
    tenantId,
  ]);
  return {
    signing: Boolean(keys),
    statement: !keys
      ? NO_CHECKPOINT_STATEMENT
      : latest
        ? `The latest checkpoint counts ${latest.treeSize} ${latest.treeSize === '1' ? 'entry' : 'entries'} of this organization’s journal, signed at ${latest.signedAt}. The time is this deployment’s own statement.`
        : 'No checkpoint of this organization’s journal has been signed yet.',
    origin: keys && tree ? `${keys.origin}/journal/${tree.journal_id}` : null,
    publicKeySha256: keys ? keySha256(keys.current) : null,
    entries: String(await journalTreeSize(client, tenantId)),
    latest,
    problems: problems.rows.map((row) => ({
      kind: row.kind,
      foundAt: row.found_at.toISOString(),
      statement: row.detail.statement ?? 'The tree refused entries of the journal.',
    })),
  };
}

/** The consistency proof between two sizes the organization's tree has reached, with the origin it is signed under. */
export async function journalConsistency(
  client: PoolClient,
  tenantId: string,
  first: number,
  second: number,
): Promise<{ origin: string; first: string; second: string; proof: string[] }> {
  const keys = journalCheckpointKeys();
  const tree = (
    await client.query<{ journal_id: string }>('SELECT journal_id FROM journal_trees WHERE tenant_id=$1', [tenantId])
  ).rows[0];
  if (!keys || !tree) throw new DomainError(404, 'journal_tree_not_found', NO_CHECKPOINT_STATEMENT);
  const size = await journalTreeSize(client, tenantId);
  if (first > second || second > size)
    throw new DomainError(
      400,
      'journal_size_unknown',
      `The journal’s tree holds ${size} ${size === 1 ? 'entry' : 'entries'}: give two sizes it has reached, the smaller first`,
    );
  return {
    origin: `${keys.origin}/journal/${tree.journal_id}`,
    first: String(first),
    second: String(second),
    proof: (await rangeHashes(client, tenantId, merkleConsistencyRanges(first, second))).map((hash) =>
      hash.toString('base64'),
    ),
  };
}
