import { createHash } from 'node:crypto';

/**
 * The Merkle tree of RFC 6962, section 2.1, over SHA-256: a leaf hashes as SHA-256(0x00 || entry), an inner node as
 * SHA-256(0x01 || left || right), and a tree of n leaves splits at the largest power of two smaller than n. Nothing
 * here reads a database: a root or a proof is described as the complete subtrees it is folded from, which a caller
 * fetches and hands back.
 */

function sha256(...parts: Uint8Array[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}
const LEAF = Buffer.from([0]);
const NODE = Buffer.from([1]);

export function merkleLeafHash(entry: Uint8Array): Buffer {
  return sha256(LEAF, entry);
}
export function merkleNodeHash(left: Uint8Array, right: Uint8Array): Buffer {
  return sha256(NODE, left, right);
}
/** The root of a tree with no leaves. */
export const MERKLE_EMPTY_ROOT: Buffer = sha256();

/** A complete subtree: the node at this level and index covers leaves index·2^level up to (index+1)·2^level. */
export interface MerkleNode {
  level: number;
  index: number;
}
/** Leaves begin (included) to end (excluded). */
export type MerkleRange = readonly [begin: number, end: number];

function size(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} is not a count of leaves`);
  return value;
}
/** The largest power of two smaller than n, for n of at least 2. */
function split(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/**
 * The complete subtrees a range is folded from, left to right. A range a tree or a proof names begins at a multiple
 * of a power of two no smaller than its length, so each piece is a whole node.
 */
export function merkleRangeNodes([begin, end]: MerkleRange): MerkleNode[] {
  size(begin, 'begin');
  size(end, 'end');
  const nodes: MerkleNode[] = [];
  let at = begin;
  while (at < end) {
    let level = 0;
    while (at % 2 ** (level + 1) === 0 && at + 2 ** (level + 1) <= end) level++;
    nodes.push({ level, index: at / 2 ** level });
    at += 2 ** level;
  }
  return nodes;
}

/** The hash of a range from its complete subtrees, in the order merkleRangeNodes gives: folded from the right. */
export function merkleFold(hashes: readonly Uint8Array[]): Buffer {
  if (!hashes.length) return MERKLE_EMPTY_ROOT;
  let hash: Buffer = Buffer.from(hashes[hashes.length - 1]!);
  for (let index = hashes.length - 2; index >= 0; index--) hash = merkleNodeHash(hashes[index]!, hash);
  return hash;
}

/** The ranges whose hashes prove that the leaf at an index is in a tree of a size, in the order of the audit path. */
export function merkleInclusionRanges(leafIndex: number, treeSize: number): MerkleRange[] {
  size(leafIndex, 'leaf index');
  size(treeSize, 'tree size');
  if (leafIndex >= treeSize) throw new Error('The leaf is not in a tree of this size');
  const path = (m: number, begin: number, end: number): MerkleRange[] => {
    const n = end - begin;
    if (n === 1) return [];
    const k = split(n);
    return m < k
      ? [...path(m, begin, begin + k), [begin + k, end]]
      : [...path(m - k, begin + k, end), [begin, begin + k]];
  };
  return path(leafIndex, 0, treeSize);
}

/** The ranges whose hashes prove that a tree of the second size only added to a tree of the first (RFC 6962 2.1.2). */
export function merkleConsistencyRanges(first: number, second: number): MerkleRange[] {
  size(first, 'first size');
  size(second, 'second size');
  if (first > second) throw new Error('The first tree is larger than the second');
  if (first === 0 || first === second) return [];
  const proof = (m: number, begin: number, end: number, whole: boolean): MerkleRange[] => {
    const n = end - begin;
    if (m === n) return whole ? [] : [[begin, end]];
    const k = split(n);
    return m <= k
      ? [...proof(m, begin, begin + k, whole), [begin + k, end]]
      : [...proof(m - k, begin + k, end, false), [begin, begin + k]];
  };
  return proof(first, 0, second, true);
}

const equal = (left: Uint8Array, right: Uint8Array) => Buffer.from(left).equals(Buffer.from(right));

/** Whether an audit path leads from a leaf hash at an index to the root of a tree of a size (RFC 9162 2.1.3.2). */
export function verifyMerkleInclusion(
  leafIndex: number,
  treeSize: number,
  leafHash: Uint8Array,
  path: readonly Uint8Array[],
  root: Uint8Array,
): boolean {
  if (!Number.isSafeInteger(leafIndex) || !Number.isSafeInteger(treeSize) || leafIndex < 0 || leafIndex >= treeSize)
    return false;
  let fn = BigInt(leafIndex);
  let sn = BigInt(treeSize) - 1n;
  let hash: Buffer = Buffer.from(leafHash);
  for (const sibling of path) {
    if (sn === 0n) return false;
    if (fn & 1n || fn === sn) {
      hash = merkleNodeHash(sibling, hash);
      if (!(fn & 1n))
        do {
          fn >>= 1n;
          sn >>= 1n;
        } while (!(fn & 1n) && fn !== 0n);
    } else hash = merkleNodeHash(hash, sibling);
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && equal(hash, root);
}

/** Whether a consistency proof shows the second tree only added to the first (RFC 9162 2.1.4.2). */
export function verifyMerkleConsistency(
  first: number,
  second: number,
  firstRoot: Uint8Array,
  secondRoot: Uint8Array,
  proof: readonly Uint8Array[],
): boolean {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first < 0 || first > second) return false;
  if (first === second) return proof.length === 0 && equal(firstRoot, secondRoot);
  if (first === 0) return proof.length === 0 && equal(firstRoot, MERKLE_EMPTY_ROOT);
  const path = [...proof];
  // A first tree that is one whole subtree is its own first step.
  if ((BigInt(first) & (BigInt(first) - 1n)) === 0n) path.unshift(firstRoot);
  if (!path.length) return false;
  let fn = BigInt(first) - 1n;
  let sn = BigInt(second) - 1n;
  while (fn & 1n) {
    fn >>= 1n;
    sn >>= 1n;
  }
  let fr: Buffer = Buffer.from(path[0]!);
  let sr: Buffer = Buffer.from(path[0]!);
  for (const step of path.slice(1)) {
    if (sn === 0n) return false;
    if (fn & 1n || fn === sn) {
      fr = merkleNodeHash(step, fr);
      sr = merkleNodeHash(step, sr);
      if (!(fn & 1n))
        do {
          fn >>= 1n;
          sn >>= 1n;
        } while (!(fn & 1n) && fn !== 0n);
    } else sr = merkleNodeHash(sr, step);
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && equal(fr, firstRoot) && equal(sr, secondRoot);
}
