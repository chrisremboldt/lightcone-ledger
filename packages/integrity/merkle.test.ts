import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MERKLE_EMPTY_ROOT,
  checkpointBody,
  ed25519RawPublicKey,
  ed25519Signer,
  merkleConsistencyRanges,
  merkleFold,
  merkleInclusionRanges,
  merkleLeafHash,
  merkleNodeHash,
  merkleRangeNodes,
  noteKeyId,
  parseSignedNote,
  signCheckpoint,
  verifyCheckpoint,
  verifyMerkleConsistency,
  verifyMerkleInclusion,
  type MerkleRange,
} from './src/index.js';

/** The tree as RFC 6962 section 2.1 defines it, with no cleverness: the reference the stored-node code is held to. */
function naiveRoot(leaves: readonly Buffer[]): Buffer {
  if (!leaves.length) return createHash('sha256').digest();
  if (leaves.length === 1) return merkleLeafHash(leaves[0]!);
  let k = 1;
  while (k * 2 < leaves.length) k *= 2;
  return merkleNodeHash(naiveRoot(leaves.slice(0, k)), naiveRoot(leaves.slice(k)));
}

const SIZES = 72;
const leaves = Array.from({ length: SIZES }, (_, index) => createHash('sha256').update(`entry ${index}`).digest());

/** Every complete subtree of the full tree, as a deployment stores them: level 0 is the leaf hashes. */
const stored = new Map<string, Buffer>();
for (let level = 0; 2 ** level <= SIZES; level++)
  for (let index = 0; (index + 1) * 2 ** level <= SIZES; index++)
    stored.set(
      `${level}:${index}`,
      level === 0
        ? merkleLeafHash(leaves[index]!)
        : merkleNodeHash(stored.get(`${level - 1}:${index * 2}`)!, stored.get(`${level - 1}:${index * 2 + 1}`)!),
    );
const rangeHash = (range: MerkleRange) =>
  merkleFold(merkleRangeNodes(range).map(({ level, index }) => stored.get(`${level}:${index}`)!));
const root = (size: number) => rangeHash([0, size]);

describe('the Merkle tree of RFC 6962', () => {
  // The reference leaves and roots of the Certificate Transparency reference implementation's Merkle tree tests
  // (google/certificate-transparency, merkle_tree_test.cc), which transparency-dev/merkle's tests reuse.
  it('gives the published roots for the reference leaves', () => {
    const reference = [
      '',
      '00',
      '10',
      '2021',
      '3031',
      '40414243',
      '5051525354555657',
      '606162636465666768696a6b6c6d6e6f',
    ];
    const roots = [
      '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d',
      'fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125',
      'aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77',
      'd37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7',
      '4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4',
      '76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef',
      'ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c',
      '5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328',
    ];
    const hashes = reference.map((entry) => merkleLeafHash(Buffer.from(entry, 'hex')));
    const levels = new Map<string, Buffer>(hashes.map((hash, index) => [`0:${index}`, hash]));
    for (let level = 1; level <= 3; level++)
      for (let index = 0; (index + 1) * 2 ** level <= 8; index++)
        levels.set(
          `${level}:${index}`,
          merkleNodeHash(levels.get(`${level - 1}:${index * 2}`)!, levels.get(`${level - 1}:${index * 2 + 1}`)!),
        );
    for (let size = 1; size <= 8; size++)
      expect(
        merkleFold(merkleRangeNodes([0, size]).map(({ level, index }) => levels.get(`${level}:${index}`)!)).toString(
          'hex',
        ),
      ).toBe(roots[size - 1]);
    expect(MERKLE_EMPTY_ROOT.toString('hex')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('folds every root from stored complete subtrees as the naive tree computes it', () => {
    for (let size = 0; size <= SIZES; size++) expect(root(size).equals(naiveRoot(leaves.slice(0, size)))).toBe(true);
  });

  it('proves every leaf of every tree, and no other leaf, index or size', () => {
    for (let size = 1; size <= SIZES; size++)
      for (let index = 0; index < size; index++) {
        const path = merkleInclusionRanges(index, size).map(rangeHash);
        const leaf = merkleLeafHash(leaves[index]!);
        expect(verifyMerkleInclusion(index, size, leaf, path, root(size))).toBe(true);
        expect(verifyMerkleInclusion(index, size, merkleLeafHash(leaves[(index + 1) % SIZES]!), path, root(size))).toBe(
          false,
        );
        if (size > 1) {
          expect(verifyMerkleInclusion((index + 1) % size, size, leaf, path, root(size))).toBe(false);
          expect(verifyMerkleInclusion(index, size, leaf, path.slice(1), root(size))).toBe(false);
        }
        expect(verifyMerkleInclusion(index, size, leaf, path, root(size - 1))).toBe(false);
      }
  });

  it('shows every later tree only added to every earlier one, and refuses a tree that changed a leaf', () => {
    const changed = (size: number, at: number) =>
      naiveRoot(leaves.slice(0, size).map((leaf, index) => (index === at ? Buffer.alloc(32, 7) : leaf)));
    for (let second = 1; second <= SIZES; second++)
      for (let first = 1; first <= second; first++) {
        const proof = merkleConsistencyRanges(first, second).map(rangeHash);
        expect(verifyMerkleConsistency(first, second, root(first), root(second), proof)).toBe(true);
        // A first tree whose last leaf differs is not a prefix of the second.
        expect(verifyMerkleConsistency(first, second, changed(first, first - 1), root(second), proof)).toBe(false);
        // A second tree rebuilt from inside the first is not an extension of it.
        expect(verifyMerkleConsistency(first, second, root(first), changed(second, 0), proof)).toBe(false);
        if (first < second)
          expect(verifyMerkleConsistency(first, second, root(first), root(second), proof.slice(0, -1))).toBe(false);
      }
    expect(verifyMerkleConsistency(0, 5, MERKLE_EMPTY_ROOT, root(5), [])).toBe(true);
    expect(verifyMerkleConsistency(5, 4, root(5), root(4), [])).toBe(false);
  });
});

describe('a signed checkpoint', () => {
  const key = () => ed25519Signer(generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }));
  const origin = 'ledger.example.org/journal/5f3a9c0e7b2d4a61';
  const clockName = 'ledger.example.org/clock';
  const body = { origin, treeSize: 1204, rootHash: root(64) };

  it('is three lines, the log signature under the origin and the time under the clock', () => {
    const signer = key();
    const note = signCheckpoint(body, { signers: [signer], clockName, time: 1795867200 });
    expect(note.startsWith(`${origin}\n1204\n${root(64).toString('base64')}\n\n`)).toBe(true);
    const { text, signatures } = parseSignedNote(note);
    expect(text).toBe(checkpointBody(body));
    expect(signatures.map((entry) => entry.name)).toEqual([origin, clockName]);
    expect(signatures[0]!.keyId.equals(noteKeyId(origin, 0x01, signer.publicKey))).toBe(true);
    expect(signatures[1]!.keyId.equals(noteKeyId(clockName, 0x04, signer.publicKey))).toBe(true);
    expect(signatures[1]!.signature.readBigUInt64BE(0)).toBe(1795867200n);
    expect(verifyCheckpoint(note, [signer.publicKey])).toMatchObject({
      origin,
      treeSize: 1204,
      signedAt: 1795867200,
      clockName,
    });
  });

  it('does not verify under another key, with a changed line, or with a changed time', () => {
    const signer = key();
    const note = signCheckpoint(body, { signers: [signer], clockName, time: 1795867200 });
    expect(verifyCheckpoint(note, [key().publicKey])).toBeNull();
    expect(verifyCheckpoint(note.replace('\n1204\n', '\n1205\n'), [signer.publicKey])).toBeNull();
    const { signatures } = parseSignedNote(note);
    const later = Buffer.concat([signatures[1]!.keyId, signatures[1]!.signature]);
    later.writeBigUInt64BE(1795867201n, 4);
    const moved = note.replace(
      Buffer.concat([signatures[1]!.keyId, signatures[1]!.signature]).toString('base64'),
      later.toString('base64'),
    );
    expect(verifyCheckpoint(moved, [signer.publicKey])).toMatchObject({ treeSize: 1204, signedAt: null });
  });

  it('carries both keys while one replaces the other', () => {
    const [current, previous] = [key(), key()];
    const note = signCheckpoint(body, { signers: [current, previous], clockName, time: 1795867200 });
    expect(verifyCheckpoint(note, [previous.publicKey])).toMatchObject({ treeSize: 1204, signedAt: null });
    expect(verifyCheckpoint(note, [current.publicKey])?.signedAt).toBe(1795867200);
    expect(ed25519RawPublicKey(generateKeyPairSync('ed25519').publicKey)).toHaveLength(32);
  });

  it('never signs the same bytes as a log signature and as a statement of time', () => {
    // The two messages one key signs: the three lines, and "cosignature/v1" before them. An origin begins with the
    // deployment's name and holds no newline, so no checkpoint's first line is the cosignature's.
    expect(() => checkpointBody({ ...body, origin: 'cosignature/v1\ntime 1' })).toThrow();
    expect(() => checkpointBody({ ...body, origin: 'a+b' })).toThrow();
  });
});
