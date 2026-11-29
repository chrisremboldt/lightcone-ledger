import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  JournalProofSchema,
  PROOF_FOLLOWS_STATEMENT,
  type FindingPacket,
  type JournalProof,
} from '../../packages/contracts/src/index.js';
import { canonicalDigest, canonicalize, sha256, type NoteSigner } from '../../packages/integrity/src/index.js';
import { journalKeysDocument } from '../../packages/domain/src/journal-checkpoints.js';
import * as checkpoints from '../../tools/verifier/checkpoint.mjs';
import { verifyFindingPacket } from '../../tools/verifier/finding-packet.mjs';
import { startTimestampAuthority, type TimestampAuthority } from '../timestamp-authority.js';
import { toyFinding, toyIssue, toyPacket, verifyOffline } from './finding-packet-fixture.js';
import { ToyJournal, toyProof, toySigner, TOY_ORIGIN, type ToyPosition } from './journal-proof-fixture.js';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

/**
 * A finding packet with the proof issued beside it, as a made-up deployment would give them: the packet's entries and
 * the entry that records its issue are counted into the organization's tree, and a checkpoint of it is signed.
 */
interface Issued {
  journal: ToyJournal;
  signer: NoteSigner;
  packet: FindingPacket;
  positions: ToyPosition[];
  proof: JournalProof;
  keys: Buffer[];
}

const SIGNED_AT = '2026-11-02T11:00:30.000Z';

function issued(options: { before?: number; timestamps?: JournalProof['timestamps'] } = {}): Issued {
  const signer = toySigner();
  const journal = new ToyJournal('toy-tenant');
  // Entries of other streams the organization recorded before, so the packet's are not the first leaves.
  for (let index = 0; index < (options.before ?? 5); index++)
    journal.append('toy-other-stream', 'toy.entry', { index }, '2026-11-01T09:00:00.000Z');
  const packet = toyPacket(toyFinding().sources, {
    ...toyIssue,
    checkpoint: {
      state: 'proof_follows',
      origin: TOY_ORIGIN,
      publicKeySha256: createHash('sha256').update(signer.publicKey).digest('hex'),
      latest: journal.note(signer, '2026-11-02T10:00:00.000Z'),
      statement: PROOF_FOLLOWS_STATEMENT,
    },
  });
  const positions = packet.events.map((entry) => {
    const envelope = JSON.parse(entry.canonicalEnvelope) as { streamId: string; sequence: string };
    return {
      streamId: envelope.streamId,
      sequence: envelope.sequence,
      previousHash: entry.previousHash,
      envelopeDigest: entry.envelopeDigest,
      entryHash: entry.entryHash,
      leafIndex: journal.add(entry.entryHash),
    };
  });
  const issue = journal.append(
    'toy-packet-stream',
    'finding-packet.issue',
    { kind: 'finding-packet.issue', packetId: toyIssue.packetId, manifestDigest: packet.manifestDigest },
    toyIssue.issuedAt,
  );
  const proof = toyProof(journal, {
    signer,
    signedAt: SIGNED_AT,
    export: { format: packet.format, id: toyIssue.packetId, manifestDigest: packet.manifestDigest },
    issue,
    positions,
    timestamps: options.timestamps,
  });
  return { journal, signer, packet, positions, proof, keys: [signer.publicKey] };
}

function failure(run: () => unknown): { code: string; path: string; message: string } {
  try {
    run();
  } catch (error: any) {
    return error.issues[0];
  }
  throw new Error('The check passed');
}
const check = (value: Issued, journal: Record<string, unknown> = {}) =>
  verifyFindingPacket(value.packet, { journal: { proof: value.proof, keys: value.keys, ...journal } });

describe('a finding packet checked with the journal proof issued beside it', () => {
  let authority: TimestampAuthority;
  beforeAll(async () => {
    authority = await startTimestampAuthority();
  });
  afterAll(() => authority.close());

  test('the proof a deployment gives is the contract’s, and a good export verifies against the public key alone', () => {
    const value = issued();
    const ajv = addFormats(new Ajv({ strict: false }));
    expect(ajv.validate(JournalProofSchema, value.proof), JSON.stringify(ajv.errors)).toBe(true);
    const result = check(value);
    expect(result).toMatchObject({
      status: 'verified',
      authenticity: { checked: true, message: expect.stringMatching(/journal entry that records the packet’s issue/) },
      checkpoint: {
        status: 'verified',
        origin: TOY_ORIGIN,
        treeSize: String(value.journal.size),
        signedAt: SIGNED_AT,
        signedTimeIs: expect.stringMatching(
          /the deployment’s own statement.*ledger\.example\.org\/clock.*not a witness/,
        ),
        publicKeySha256: sha256(value.signer.publicKey),
        issue: 'under_checkpoint',
        positions: { stated: value.packet.events.length, proved: value.packet.events.length },
        timestamps: [],
      },
    });
    const notChecked = result.notChecked.join('\n');
    expect(notChecked).not.toMatch(/Journal membership/);
    expect(notChecked).toMatch(/only history the deployment signed/);
    expect(notChecked).toMatch(/A time from outside the deployment: the signed time is the deployment’s own statement/);
    expect(notChecked).toMatch(/it is the key you gave/);
    // The digest kept separately still works beside the proof, and a wrong one still fails.
    expect(verifyFindingPacket(value.packet, { expectedManifestDigest: value.packet.manifestDigest }).status).toBe(
      'verified',
    );
  });

  test('says what is not shown when the proof or the key is missing, and never that the packet is the one issued', () => {
    const value = issued();
    const alone = verifyFindingPacket(value.packet);
    expect(alone).toMatchObject({
      status: 'internally_consistent',
      checkpoint: { status: 'not_given', statement: PROOF_FOLLOWS_STATEMENT },
    });
    expect(alone.notChecked[0]).toMatch(/^No journal proof was given/);
    expect(alone.notChecked.join('\n')).toMatch(/Journal membership/);
    const unsigned = verifyFindingPacket(value.packet, { journal: { proof: value.proof } });
    expect(unsigned).toMatchObject({
      status: 'internally_consistent',
      authenticity: { checked: false },
      checkpoint: { status: 'unsigned', publicKeySha256: null, signedAt: null },
    });
    expect(unsigned.notChecked[0]).toMatch(/^No public key was given.*nothing shows who signed it/);
    expect(unsigned.notChecked.join('\n')).toMatch(/Journal membership/);
  });

  test('refuses a packet without its statement about checkpoints, or with one of other words', () => {
    const value = issued();
    for (const change of [
      (packet: any) => delete packet.manifest.checkpoint,
      (packet: any) => (packet.manifest.checkpoint = { state: 'none', statement: 'No checkpoint.' }),
      (packet: any) => (packet.manifest.checkpoint.latest = 'not a checkpoint'),
    ]) {
      const changed = structuredClone(value.packet);
      change(changed);
      changed.manifestDigest = canonicalDigest(changed.manifest);
      expect(failure(() => verifyFindingPacket(changed)).code).toMatch(/^packet_(shape|checkpoint)$/);
    }
  });

  test('an altered entry: the file no longer is the one the journal recorded, and its entry is not in the tree', () => {
    const value = issued();
    const changed = structuredClone(value.packet);
    changed.manifest.statements = [...changed.manifest.statements];
    changed.manifest.issuedAt = '2026-11-02T11:00:01.000Z';
    changed.manifestDigest = canonicalDigest(changed.manifest);
    // Changed after issue: the issue entry under the checkpoint names the digest of the packet as it was issued.
    expect(failure(() => check({ ...value, packet: changed }))).toMatchObject({
      code: 'checkpoint_issue',
      message: expect.stringMatching(/another export or another organization|names another manifest digest/),
    });
    // Even with a proof made over for the changed file, an entry that was altered has no leaf: the proof for its
    // position is the proof of the entry that was there.
    const position = value.proof.positions[2]!;
    const altered = structuredClone(value.proof);
    altered.positions[2] = { ...position, entryHash: sha256('an entry that was never counted') };
    expect(failure(() => check({ ...value, proof: altered })).code).toBe('checkpoint_position');
  });

  test('a checkpoint from another key, and one whose signature was changed', () => {
    const value = issued();
    const other = toySigner();
    expect(failure(() => check({ ...value, keys: [other.publicKey] }))).toMatchObject({
      code: 'checkpoint_key',
      message: expect.stringMatching(/signed by another key/),
    });
    // The same journal signed by someone else's key, presented with the deployment's public key.
    const forged = {
      ...value.proof,
      checkpoint: { ...value.proof.checkpoint, note: value.journal.note(other, SIGNED_AT) },
    };
    expect(failure(() => check({ ...value, proof: forged })).code).toBe('checkpoint_key');
    // The deployment's own note with one more entry claimed.
    const note = value.proof.checkpoint.note.replace(`\n${value.journal.size}\n`, `\n${value.journal.size + 1}\n`);
    const recounted = { ...value.proof, checkpoint: { ...value.proof.checkpoint, note } };
    expect(failure(() => check({ ...value, proof: recounted })).code).toBe('checkpoint_signature');
    // A retired key the checker also holds still verifies what it signed.
    expect(check({ ...value, keys: [other.publicKey, value.signer.publicKey] }).status).toBe('verified');
  });

  test('a file that is not a journal proof, or whose checkpoint is not a signed note', () => {
    const value = issued();
    expect(
      failure(() => check({ ...value, proof: { ...value.proof, format: 'ledger.journal-proof.0' } as never })),
    ).toMatchObject({
      code: 'checkpoint_format',
      path: '$',
    });
    const unsigned = value.proof.checkpoint.note.slice(0, value.proof.checkpoint.note.lastIndexOf('\n\n') + 1);
    for (const note of ['not a checkpoint', unsigned, `${value.proof.checkpoint.note}x`])
      expect(
        failure(() => check({ ...value, proof: { ...value.proof, checkpoint: { ...value.proof.checkpoint, note } } })),
        note,
      ).toMatchObject({ code: 'checkpoint_format', path: '$.checkpoint.note' });
    // An audit path that is not hashes, and a leaf index that is not a count.
    const first = value.proof.positions[0]!;
    const position = (change: object) => ({
      ...value.proof,
      positions: [{ ...first, ...change }, ...value.proof.positions.slice(1)],
    });
    expect(failure(() => check({ ...value, proof: position({ inclusion: ['AAAA'] }) })).code).toBe('checkpoint_format');
    expect(failure(() => check({ ...value, proof: position({ leafIndex: '-1' }) })).code).toBe('checkpoint_format');
  });

  test('a proof for the wrong position', () => {
    const value = issued();
    const swap = (change: (proof: JournalProof) => void) => {
      const proof = structuredClone(value.proof);
      change(proof);
      return failure(() => check({ ...value, proof }));
    };
    // The audit path of another leaf.
    expect(swap((proof) => (proof.positions[0]!.inclusion = proof.positions[1]!.inclusion))).toMatchObject({
      code: 'checkpoint_position',
      path: '$.positions[0].inclusion',
    });
    // The right path at another index.
    expect(swap((proof) => (proof.positions[0]!.leafIndex = proof.positions[1]!.leafIndex)).code).toBe(
      'checkpoint_position',
    );
    // An entry of another stream offered for this position.
    expect(swap((proof) => (proof.positions[0]!.streamId = 'toy-other-stream')).code).toBe('checkpoint_position');
    // A position the packet states left out of the proof, with the reason the deployment gave.
    expect(
      swap((proof) => {
        const [left] = proof.positions.splice(3, 1);
        proof.notCovered.push({
          streamId: left!.streamId,
          sequence: left!.sequence,
          entryHash: left!.entryHash,
          reason:
            'The journal’s tree holds another entry at this position of the stream than the one the export states.',
        });
      }),
    ).toMatchObject({
      code: 'checkpoint_position',
      message: expect.stringMatching(/holds another entry at this position/),
    });
    // The issue entry of another organization, or under a path that does not lead to the head.
    expect(swap((proof) => (proof.tenantId = 'toy-other-tenant')).code).toBe('checkpoint_issue');
    expect(swap((proof) => proof.issue!.inclusion.pop()).code).toBe('checkpoint_issue');
    expect(swap((proof) => (proof.issue = null)).code).toBe('checkpoint_issue');
  });

  test('a journal rebuilt after a checkpoint that was kept', () => {
    const value = issued({ before: 9 });
    const keptAt = 7;
    const kept = value.journal.note(value.signer, '2026-11-01T12:00:00.000Z', keptAt);
    // The journal as it stands only added to the kept checkpoint.
    const honest = check(value, { kept: [{ note: kept, consistency: value.journal.consistency(keptAt) }] });
    expect(honest.checkpoint.kept).toEqual([
      // Its signed time is printed as every other time of the result is, never as seconds.
      { treeSize: String(keptAt), signedAt: '2026-11-01T12:00:00.000Z', consistency: 'shown' },
    ]);
    // Without the consistency proof nothing is claimed either way.
    const unshown = check(value, { kept: [{ note: kept }] });
    expect(unshown.checkpoint.kept[0]).toMatchObject({ consistency: 'not_given' });
    expect(unshown.notChecked.join('\n')).toMatch(/no consistency proof was given/);
    // A journal rebuilt from inside the kept checkpoint, signed again with the deployment's own key: every check
    // that uses only the new journal passes, and the checkpoint kept outside shows it.
    const rebuilt = new ToyJournal('toy-tenant');
    value.journal.leaves.forEach((hash, index) => rebuilt.add(index === 3 ? sha256('a rewritten entry') : hash));
    const proof = toyProof(rebuilt, {
      signer: value.signer,
      signedAt: SIGNED_AT,
      export: value.proof.export,
      issue: {
        canonicalEnvelope: value.proof.issue!.canonicalEnvelope,
        envelopeDigest: sha256(value.proof.issue!.canonicalEnvelope),
        previousHash: value.proof.issue!.previousHash,
        entryHash: value.proof.issue!.entryHash,
        leafIndex: Number(value.proof.issue!.leafIndex),
      },
      positions: value.positions,
    });
    expect(check({ ...value, proof }).status).toBe('verified');
    expect(
      failure(() => check({ ...value, proof }, { kept: [{ note: kept, consistency: rebuilt.consistency(keptAt) }] })),
    ).toMatchObject({ code: 'checkpoint_consistency', message: expect.stringMatching(/rebuilt/) });
    // A journal cut back and grown again to the same count has another head at that count.
    const sameSize = value.journal.note(value.signer, SIGNED_AT, value.journal.size);
    expect(check(value, { kept: [{ note: sameSize }] }).checkpoint.kept[0]).toMatchObject({ consistency: 'shown' });
    expect(failure(() => check({ ...value, proof }, { kept: [{ note: sameSize }] }))).toMatchObject({
      code: 'checkpoint_consistency',
    });
    // A kept checkpoint of another journal, or one the given key did not sign, is not a checkpoint to rely on.
    expect(
      failure(() => check(value, { kept: [{ note: value.journal.note(toySigner(), SIGNED_AT, keptAt) }] })).code,
    ).toBe('checkpoint_consistency');
  });

  test('a backdated entry: one that states a time before a kept checkpoint that does not cover it', () => {
    const value = issued({ before: 9 });
    const keptAt = 9;
    // Kept the day after the packet's entries say they were received, and counting none of them.
    const late = value.journal.note(value.signer, '2026-11-03T10:00:00.000Z', keptAt);
    expect(
      failure(() => check(value, { kept: [{ note: late, consistency: value.journal.consistency(keptAt) }] })),
    ).toMatchObject({
      code: 'checkpoint_backdated',
      message: expect.stringMatching(
        /states it was received at 2026-11-02T.*kept, signed at 2026-11-03T10:00:00.000Z, counts 9 entries/,
      ),
    });
    // The same checkpoint signed before they were received contradicts nothing.
    const early = value.journal.note(value.signer, '2026-11-02T09:00:00.000Z', keptAt);
    expect(check(value, { kept: [{ note: early, consistency: value.journal.consistency(keptAt) }] }).status).toBe(
      'verified',
    );
    // Without the consistency proof the kept checkpoint is not known to be of this history, so nothing is concluded.
    expect(check(value, { kept: [{ note: late }] }).status).toBe('verified');
  });

  test('a time-stamp token: read for what it is about, never trusted, and one about another digest fails', () => {
    const bare = issued();
    const digest = createHash('sha256').update(bare.proof.checkpoint.note, 'utf8').digest();
    authority.time = new Date('2026-11-02T11:00:31.000Z');
    const token = (bytes: Buffer) => [
      { authority: authority.url, receivedAt: '2026-11-02T11:00:32.000Z', responseBase64: bytes.toString('base64') },
    ];
    const stamped = check({ ...bare, proof: { ...bare.proof, timestamps: token(authority.answer(digest)) } });
    expect(stamped.checkpoint.timestamps).toEqual([
      {
        status: 'imprint_matches',
        authority: authority.url,
        policy: '2.999.3161.1',
        serial: expect.stringMatching(/^[0-9a-f]+$/),
        time: '2026-11-02T11:00:31.000Z',
        accuracySeconds: 1,
        authoritySignature: 'not_checked',
      },
    ]);
    expect(stamped.notChecked.join('\n')).toMatch(/time-stamp authority’s own signature and certificate.*openssl/);
    expect(stamped.notChecked.join('\n')).not.toMatch(/A time from outside the deployment/);
    const another = authority.answer(createHash('sha256').update('another checkpoint').digest());
    expect(failure(() => check({ ...bare, proof: { ...bare.proof, timestamps: token(another) } }))).toMatchObject({
      code: 'timestamp_imprint',
      path: '$.timestamps[0]',
    });
    // Tokens the walk does not accept are reported as not checked, never as failed: an answer of indefinite length,
    // a page of text, a refusal, a token of a SHA-512 imprint, and bytes after the answer.
    const granted = authority.answer(digest);
    // The second place the SHA-256 identifier stands is the imprint's; the first is the signed data's own list.
    const sha256Id = Buffer.from('608648016503040201', 'hex');
    const sha512 = Buffer.from(granted);
    sha512[sha512.indexOf(sha256Id, sha512.indexOf(sha256Id) + 1) + 8] = 0x03;
    for (const bytes of [
      Buffer.from([0x30, 0x80, 0x02, 0x01, 0x00, 0x00, 0x00]),
      Buffer.from('<html>Not a time-stamp</html>'),
      Buffer.from('3003300102', 'hex'),
      Buffer.from('30053003020102', 'hex'),
      sha512,
      Buffer.concat([granted, Buffer.from([0])]),
      Buffer.alloc(70_000, 0x30),
    ]) {
      const result = check({ ...bare, proof: { ...bare.proof, timestamps: token(bytes) } });
      expect(result.status).toBe('verified');
      expect(result.checkpoint.timestamps).toEqual([
        {
          status: 'not_checked',
          authority: authority.url,
          reason: expect.stringMatching(/not in a form this verifier reads/),
        },
      ]);
      expect(result.notChecked.join('\n')).toMatch(/token this verifier could not read/);
    }
  });

  test('the command checks the files a person holds, offline, and writes the token for openssl', () => {
    const bare = issued({ before: 9 });
    const digest = createHash('sha256').update(bare.proof.checkpoint.note, 'utf8').digest();
    const value = {
      ...bare,
      proof: {
        ...bare.proof,
        timestamps: [
          {
            authority: authority.url,
            receivedAt: '2026-11-02T11:00:32.000Z',
            responseBase64: authority.answer(digest).toString('base64'),
          },
        ],
      },
    };
    const folder = mkdtempSync(join(tmpdir(), 'ledger-journal-proof-'));
    try {
      const file = (name: string, content: string) => {
        writeFileSync(join(folder, name), content);
        return join(folder, name);
      };
      const proof = file('proof.json', canonicalize(value.proof));
      // The keys page as a person saved it, as text and as JSON, and the bare key.
      const page = journalKeysDocument({ origin: 'ledger.example.org', current: value.signer.publicKey, retired: [] });
      const keys = file('keys.json', JSON.stringify(page));
      const pem = file('key.pem', page.keys[0]!.pem);
      const kept = file('kept.txt', value.journal.note(value.signer, '2026-11-01T12:00:00.000Z', 7));
      const consistency = file('consistency.json', JSON.stringify({ proof: value.journal.consistency(7) }));
      const out = join(folder, 'timestamps');
      const run = verifyOffline(canonicalize(value.packet), [
        '--journal-proof',
        proof,
        '--checkpoint-key',
        keys,
        '--kept-checkpoint',
        kept,
        '--consistency',
        consistency,
        '--write-timestamp',
        out,
      ]);
      expect(run).toMatchObject({
        status: 0,
        result: {
          status: 'verified',
          checkpoint: {
            status: 'verified',
            kept: [{ consistency: 'shown' }],
            timestamps: [{ status: 'imprint_matches' }],
          },
          timestampFiles: {
            files: [`checkpoint-${value.journal.size}.txt`, `checkpoint-${value.journal.size}.tsr`],
            commands: [
              `openssl ts -verify -in checkpoint-${value.journal.size}.tsr -data checkpoint-${value.journal.size}.txt -CAfile AUTHORITY-ROOT.pem`,
            ],
          },
        },
      });
      expect(readdirSync(out).sort()).toEqual(run.result.timestampFiles.files.slice().sort());
      expect(readFileSync(join(out, run.result.timestampFiles.files[0]), 'utf8')).toBe(value.proof.checkpoint.note);
      // Asked again for the same folder, it writes over nothing and says which file is in the way.
      const again = verifyOffline(canonicalize(value.packet), [
        '--journal-proof',
        proof,
        '--checkpoint-key',
        keys,
        '--write-timestamp',
        out,
      ]);
      expect(again.result).toMatchObject({
        status: 'failed',
        issues: [
          { code: 'cli_arguments', message: expect.stringMatching(/already in .* nothing is written over a file/) },
        ],
      });
      for (const key of [pem, value.signer.publicKey.toString('base64')])
        expect(
          verifyOffline(canonicalize(value.packet), ['--journal-proof', proof, '--checkpoint-key', key]),
        ).toMatchObject({
          status: 0,
          result: { status: 'verified' },
        });
      // The proof alone, without a key, leaves the packet's authenticity unchecked: exit 2.
      expect(verifyOffline(canonicalize(value.packet), ['--journal-proof', proof])).toMatchObject({
        status: 2,
        result: { status: 'internally_consistent', checkpoint: { status: 'unsigned' } },
      });
      expect(
        verifyOffline(canonicalize(value.packet), [
          '--journal-proof',
          proof,
          '--checkpoint-key',
          toySigner().publicKey.toString('base64'),
        ]),
      ).toMatchObject({ status: 1, result: { status: 'failed', issues: [{ code: 'checkpoint_key' }] } });
      // The printed command, run as printed with the authority's root certificate, where openssl is on the machine.
      const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
      if (openssl.status !== 0) {
        console.warn('openssl is not on this machine: the printed openssl ts -verify command was not run');
        return;
      }
      writeFileSync(join(out, 'AUTHORITY-ROOT.pem'), authority.rootPem);
      const [command, ...args] = run.result.timestampFiles.commands[0].split(' ');
      expect(execFileSync(command, args, { cwd: out, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toMatch(
        /Verification: OK/,
      );
      // The same token against a checkpoint with one byte changed is refused by the standard tool too.
      writeFileSync(join(out, run.result.timestampFiles.files[0]), `${value.proof.checkpoint.note} `);
      expect(spawnSync(command, args, { cwd: out, encoding: 'utf8' }).status).not.toBe(0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('the verifier’s own tree and note code agree with the packages’ on every small tree', () => {
    const signer = toySigner();
    const journal = new ToyJournal('toy-tenant');
    for (let index = 0; index < 40; index++) journal.add(sha256(`entry ${index}`));
    const hash = (value: string) => Buffer.from(value, 'base64');
    for (let size = 1; size <= 40; size++) {
      const checkpoint = checkpoints.parseCheckpoint(journal.note(signer, SIGNED_AT, size));
      expect(checkpoints.verifyCheckpointSignature(checkpoint, [signer.publicKey])).toMatchObject({
        signedAt: Date.parse(SIGNED_AT) / 1000,
        clockName: 'ledger.example.org/clock',
      });
      for (let index = 0; index < size; index++) {
        const leaf = createHash('sha256')
          .update(Buffer.from([0]))
          .update(Buffer.from(journal.leaves[index]!, 'hex'))
          .digest();
        expect(
          checkpoints.verifyInclusion(
            BigInt(index),
            BigInt(size),
            leaf,
            journal.inclusion(index, size).map(hash),
            journal.root(size),
          ),
        ).toBe(true);
      }
      for (let first = 1; first <= size; first++)
        expect(
          checkpoints.verifyConsistency(
            BigInt(first),
            BigInt(size),
            journal.root(first),
            journal.root(size),
            journal.consistency(first, size).map(hash),
          ),
        ).toBe(true);
    }
  });
});
