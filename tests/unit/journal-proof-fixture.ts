import { generateKeyPairSync } from 'node:crypto';
import { JOURNAL_PROOF_FORMAT, type JournalProof } from '../../packages/contracts/src/index.js';
import {
  canonicalize,
  ed25519Signer,
  entryHash,
  INTEGRITY_VERSION,
  merkleConsistencyRanges,
  merkleFold,
  merkleInclusionRanges,
  merkleLeafHash,
  merkleNodeHash,
  merkleRangeNodes,
  sha256,
  signCheckpoint,
  type MerkleRange,
  type NoteSigner,
} from '../../packages/integrity/src/index.js';

// A made-up organization's journal tree, kept in memory: the entry hashes in the order they were counted, a
// checkpoint of any size it has reached, and the proofs a deployment would give. It is built with the packages'
// own tree code, so the offline verifier, which has its own, is checked against a second implementation.

export const TOY_ORIGIN = 'ledger.example.org/journal/5f3a9c0e7b2d4a61';
export const TOY_CLOCK = 'ledger.example.org/clock';

export function toySigner(): NoteSigner {
  return ed25519Signer(generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }));
}

export interface ToyEntry {
  canonicalEnvelope: string;
  envelopeDigest: string;
  previousHash: string;
  entryHash: string;
}

export class ToyJournal {
  /** Entry hashes by leaf index. */
  readonly leaves: string[] = [];
  /** Every entry appended through this journal, as its row would hold it. */
  readonly entries: {
    id: string;
    stream: string;
    sequence: string;
    previous: string;
    entry: string;
    digest: string;
    envelope: string;
    received: string;
    leafIndex: number;
  }[] = [];
  private readonly heads = new Map<string, { sequence: number; hash: string }>();

  constructor(readonly tenantId: string) {}

  get size(): number {
    return this.leaves.length;
  }
  /** Counts an entry hash into the tree and returns its leaf index. */
  add(hash: string): number {
    this.leaves.push(hash);
    return this.leaves.length - 1;
  }
  /** Appends an entry to a stream of this organization, as Ledger hashes one, and counts it. */
  append(
    streamId: string,
    type: string,
    payload: Record<string, unknown>,
    receivedAt: string,
  ): ToyEntry & { leafIndex: number } {
    const head = this.heads.get(streamId) ?? { sequence: 0, hash: '' };
    const sequence = head.sequence + 1;
    const canonicalEnvelope = canonicalize({
      eventId: `${streamId}-${sequence}`,
      tenantId: this.tenantId,
      streamId,
      sequence: String(sequence),
      type,
      schemaVersion: 1,
      principalId: 'toy-principal',
      sourceId: null,
      sourceSessionId: null,
      occurredAt: null,
      effectiveAt: null,
      receivedAt,
      causationId: null,
      artifactId: null,
      payload,
    });
    const envelopeDigest = sha256(canonicalEnvelope);
    const hash = entryHash(this.tenantId, streamId, sequence, head.hash, envelopeDigest);
    this.heads.set(streamId, { sequence, hash });
    const leafIndex = this.add(hash);
    this.entries.push({
      id: `${streamId}-${sequence}`,
      stream: streamId,
      sequence: String(sequence),
      previous: head.hash,
      entry: hash,
      digest: envelopeDigest,
      envelope: canonicalEnvelope,
      received: receivedAt,
      leafIndex,
    });
    return { canonicalEnvelope, envelopeDigest, previousHash: head.hash, entryHash: hash, leafIndex };
  }
  private node(level: number, index: number): Buffer {
    return level === 0
      ? merkleLeafHash(Buffer.from(this.leaves[index]!, 'hex'))
      : merkleNodeHash(this.node(level - 1, index * 2), this.node(level - 1, index * 2 + 1));
  }
  private range(range: MerkleRange): Buffer {
    return merkleFold(merkleRangeNodes(range).map(({ level, index }) => this.node(level, index)));
  }
  root(size = this.size): Buffer {
    return this.range([0, size]);
  }
  inclusion(leafIndex: number, size = this.size): string[] {
    return merkleInclusionRanges(leafIndex, size).map((range) => this.range(range).toString('base64'));
  }
  consistency(first: number, second = this.size): string[] {
    return merkleConsistencyRanges(first, second).map((range) => this.range(range).toString('base64'));
  }
  /** A signed checkpoint of the tree at a size, stating a time. */
  note(signer: NoteSigner, signedAt: string, size = this.size): string {
    return signCheckpoint(
      { origin: TOY_ORIGIN, treeSize: size, rootHash: this.root(size) },
      { signers: [signer], clockName: TOY_CLOCK, time: Math.floor(Date.parse(signedAt) / 1000) },
    );
  }
}

export interface ToyPosition {
  streamId: string;
  sequence: string;
  previousHash: string;
  envelopeDigest: string;
  entryHash: string;
  leafIndex: number;
}

/** The proof a deployment would issue for an export: its issue entry and each position, under a signed checkpoint. */
export function toyProof(
  journal: ToyJournal,
  options: {
    signer: NoteSigner;
    signedAt: string;
    export: { format: string; id: string; manifestDigest: string };
    issue: (ToyEntry & { leafIndex: number }) | null;
    positions: readonly ToyPosition[];
    timestamps?: JournalProof['timestamps'];
  },
): JournalProof {
  const size = journal.size;
  return {
    format: JOURNAL_PROOF_FORMAT,
    tenantId: journal.tenantId,
    export: options.export,
    checkpoint: {
      note: journal.note(options.signer, options.signedAt, size),
      treeSize: String(size),
      rootHash: journal.root(size).toString('base64'),
      signedAt: new Date(Math.floor(Date.parse(options.signedAt) / 1000) * 1000).toISOString(),
    },
    issue: options.issue
      ? {
          canonicalEnvelope: options.issue.canonicalEnvelope,
          previousHash: options.issue.previousHash,
          entryHash: options.issue.entryHash,
          leafIndex: String(options.issue.leafIndex),
          inclusion: journal.inclusion(options.issue.leafIndex, size),
        }
      : null,
    positions: options.positions.map((position) => ({
      streamId: position.streamId,
      sequence: position.sequence,
      previousHash: position.previousHash,
      envelopeDigest: position.envelopeDigest,
      entryHash: position.entryHash,
      leafIndex: String(position.leafIndex),
      inclusion: journal.inclusion(position.leafIndex, size),
    })),
    notCovered: [],
    timestamps: options.timestamps ?? [],
  };
}

/** What the fixture reads of a whole-prefix bundle or a safety export: its manifest and, for a bundle, its streams. */
export interface ToyExport {
  format: string;
  manifestDigest: string;
  manifest: { exportId: string; tenantId: string; issuedAt: string };
  streams?: { id: string; headSequence: string; headHash: string }[];
  entries?: { canonicalEnvelope: string; envelopeDigest: string; previousHash: string; entryHash: string }[];
}

/**
 * The proof a deployment would issue beside a bundle or a safety export: the head of every stream the file carries
 * is counted into a made-up tree, then the `export.issue` entry that names the file's manifest digest, and a
 * checkpoint of the tree is signed.
 */
export function toyExportProof(
  file: ToyExport,
  options: { signer?: NoteSigner; signedAt?: string; manifestDigest?: string } = {},
): { journal: ToyJournal; signer: NoteSigner; proof: JournalProof; keys: Buffer[] } {
  const signer = options.signer ?? toySigner();
  const journal = new ToyJournal(file.manifest.tenantId);
  for (let index = 0; index < 3; index++)
    journal.append('toy-earlier-stream', 'toy.entry', { index }, '2026-01-01T09:00:00.000Z');
  const positions: ToyPosition[] = (file.streams ?? [])
    .filter((stream) => stream.headSequence !== '0')
    .map((stream) => {
      const head = file.entries!.find((entry) => entry.entryHash === stream.headHash)!;
      return {
        streamId: stream.id,
        sequence: stream.headSequence,
        previousHash: head.previousHash,
        envelopeDigest: head.envelopeDigest,
        entryHash: head.entryHash,
        leafIndex: journal.add(head.entryHash),
      };
    });
  const issue = journal.append(
    `export:${file.manifest.exportId}`,
    'export.issue',
    {
      kind: 'export.issue',
      exportId: file.manifest.exportId,
      format: file.format,
      manifestDigest: options.manifestDigest ?? file.manifestDigest,
      sha256: sha256(canonicalize(file)),
      byteLength: Buffer.byteLength(canonicalize(file)),
    },
    file.manifest.issuedAt,
  );
  const proof = toyProof(journal, {
    signer,
    signedAt: options.signedAt ?? new Date(Date.parse(file.manifest.issuedAt) + 30_000).toISOString(),
    export: { format: file.format, id: file.manifest.exportId, manifestDigest: file.manifestDigest },
    issue,
    positions,
  });
  return { journal, signer, proof, keys: [signer.publicKey] };
}

export { INTEGRITY_VERSION };
