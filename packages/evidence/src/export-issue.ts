import type { CheckpointStatement } from '@ledger/contracts';
import {
  checkpointStatement,
  journalProof,
  requestJournalCheckpoint,
  type JournalProofAnswer,
  type StatedPosition,
} from '@ledger/domain';
import { parseStrictJson, sha256 } from '@ledger/integrity';
import {
  appendEvent,
  DomainError,
  readBoundedObject,
  type AuthContext,
  type ObjectStore,
  type PoolClient,
} from '@ledger/persistence';

/**
 * The issue of a flight evidence bundle, an organization review bundle or a safety export as a journal entry
 * (docs/design/journal-checkpoints.md): the entry `export.issue`, the only one of the stream `export:<id>`, names the
 * export's format, its manifest digest and the SHA-256 and length of its file. Its id is the export's own. With it
 * the export's exact digest is in the journal, and a checkpoint that covers the entry covers the file.
 *
 * No projection reads the entry. Its payload names no flight in a field `flightId`: the projector takes an entry of a
 * type it does not know that names one for a flight's own event.
 */
export const EXPORT_ISSUE_EVENT = 'export.issue';

/** What the export's manifest says about checkpoints; read before the manifest is made. */
export function exportCheckpoint(client: PoolClient, principal: AuthContext): Promise<CheckpointStatement> {
  return checkpointStatement(client, principal.tenantId);
}

/** Appends the issue entry. Called after the export's content is read and before its record row is written. */
export async function recordExportIssue(
  client: PoolClient,
  principal: AuthContext,
  issue: { id: string; format: string; manifestDigest: string; sha256: string; byteLength: number },
): Promise<void> {
  await appendEvent(client, principal, {
    id: issue.id,
    type: EXPORT_ISSUE_EVENT,
    stream: `export:${issue.id}`,
    payload: {
      kind: EXPORT_ISSUE_EVENT,
      exportId: issue.id,
      format: issue.format,
      manifestDigest: issue.manifestDigest,
      sha256: issue.sha256,
      byteLength: issue.byteLength,
    },
  });
}

/** Asks for a checkpoint that covers the export: the last statement of the command that issues it. */
export function requestExportCheckpoint(client: PoolClient, principal: AuthContext): Promise<void> {
  return requestJournalCheckpoint(client, principal.tenantId);
}

/** Refuses the proof of an export issued under an earlier format name, which has no issue entry. */
export function requireCurrentFormat(format: string, current: string): void {
  if (format !== current)
    throw new DomainError(
      409,
      'export_format_earlier',
      'This export was issued before Ledger signed checkpoints; it has no proof. Check it with the verifier of the release that issued it.',
    );
}

/**
 * The journal positions a whole-prefix bundle states: the head of every stream it carries, read from the retained
 * file itself, so the proof is of what the file says and of nothing the server remembers beside it.
 */
export async function bundleStreamHeads(
  store: ObjectStore,
  key: string,
  record: { byteLength: number; bundleSha256: string },
): Promise<StatedPosition[]> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedObject(store, key, { maxBytes: record.byteLength, timeoutMs: 10000 });
  } catch {
    throw new DomainError(
      409,
      'export_bytes_unavailable',
      'Retained evidence bundle bytes are unavailable or exceeded their byte/time bounds',
    );
  }
  if (bytes.byteLength !== record.byteLength || sha256(bytes) !== record.bundleSha256)
    throw new DomainError(
      409,
      'export_integrity_failure',
      'Retained evidence bundle bytes do not match their immutable record',
    );
  const bundle = parseStrictJson(Buffer.from(bytes).toString('utf8'), { maxBytes: record.byteLength }) as {
    streams: { id: string; headSequence: string; headHash: string }[];
  };
  return bundle.streams
    .filter((stream) => stream.headSequence !== '0')
    .map((stream) => ({ streamId: stream.id, sequence: stream.headSequence, entryHash: stream.headHash }));
}

/** The proof that an export's issue entry, and each position its file states, are under a signed checkpoint. */
export function exportJournalProof(
  client: PoolClient,
  principal: AuthContext,
  record: { id: string; format: string; manifestDigest: string },
  positions: readonly StatedPosition[],
): Promise<JournalProofAnswer> {
  return journalProof(client, principal.tenantId, {
    export: { format: record.format, id: record.id, manifestDigest: record.manifestDigest },
    issueEventId: record.id,
    positions,
  });
}
