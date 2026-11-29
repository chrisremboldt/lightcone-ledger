import { createHash, createPublicKey, verify as verifyBytes } from 'node:crypto';
import { BundleVerificationError, canonicalize, entryHash, parseStrictJson, requireValue } from './integrity.mjs';

// Checks the proof issued beside an export (ledger.journal-proof.1): a signed checkpoint of the organization's
// journal in the C2SP tlog-checkpoint form, the journal entry that records the export's issue, and each journal
// position the export states, each with its RFC 6962 audit path. It needs Node alone and imports no Ledger package.
//
// What it reads of a time-stamp token is only what binds the token to the checkpoint: the digest it is about and the
// time it states. The authority's signature and certificate are left to `openssl ts -verify`, and the result says so.

export const JOURNAL_PROOF_FORMAT = 'ledger.journal-proof.1';
export const NO_CHECKPOINT_STATEMENT = 'No checkpoint: this deployment has no signing key.';
export const PROOF_FOLLOWS_STATEMENT =
  'A proof that this export is under a signed checkpoint is issued after it, as a separate file.';
/** An entry may be received this long before a checkpoint that does not cover it without being reported. */
export const BACKDATING_TOLERANCE_SECONDS = 300;
const LOG_SIGNATURE = 0x01;
const COSIGNATURE = 0x04;
const DIGEST = /^[a-f0-9]{64}$/;
const HASH64 = /^[A-Za-z0-9+/]{43}=$/;
const COUNT = /^(?:0|[1-9][0-9]{0,15})$/;

const sha256 = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const leafHash = (entry) => sha256(Buffer.from([0]), entry);
const nodeHash = (left, right) => sha256(Buffer.from([1]), left, right);

/** Whether an audit path leads from a leaf hash at an index to the root of a tree of a size (RFC 9162 2.1.3.2). */
export function verifyInclusion(leafIndex, treeSize, leaf, path, root) {
  if (leafIndex < 0n || leafIndex >= treeSize) return false;
  let fn = leafIndex;
  let sn = treeSize - 1n;
  let hash = leaf;
  for (const sibling of path) {
    if (sn === 0n) return false;
    if (fn & 1n || fn === sn) {
      hash = nodeHash(sibling, hash);
      if (!(fn & 1n))
        do {
          fn >>= 1n;
          sn >>= 1n;
        } while (!(fn & 1n) && fn !== 0n);
    } else hash = nodeHash(hash, sibling);
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && hash.equals(root);
}

/** Whether a consistency proof shows the second tree only added to the first (RFC 9162 2.1.4.2). */
export function verifyConsistency(first, second, firstRoot, secondRoot, proof) {
  if (first <= 0n || first > second) return false;
  if (first === second) return proof.length === 0 && firstRoot.equals(secondRoot);
  const path = [...proof];
  if ((first & (first - 1n)) === 0n) path.unshift(firstRoot);
  if (!path.length) return false;
  let fn = first - 1n;
  let sn = second - 1n;
  while (fn & 1n) {
    fn >>= 1n;
    sn >>= 1n;
  }
  let fr = path[0];
  let sr = path[0];
  for (const step of path.slice(1)) {
    if (sn === 0n) return false;
    if (fn & 1n || fn === sn) {
      fr = nodeHash(step, fr);
      sr = nodeHash(step, sr);
      if (!(fn & 1n))
        do {
          fn >>= 1n;
          sn >>= 1n;
        } while (!(fn & 1n) && fn !== 0n);
    } else sr = nodeHash(sr, step);
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && fr.equals(firstRoot) && sr.equals(secondRoot);
}

// --- The signed note ---

const keyId = (name, type, publicKey) =>
  createHash('sha256')
    .update(name, 'utf8')
    .update(Buffer.from([0x0a, type]))
    .update(publicKey)
    .digest()
    .subarray(0, 4);
const publicKeyObject = (raw) =>
  createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });

/** A signed checkpoint's three lines and signature lines; any other text is refused with checkpoint_format. */
export function parseCheckpoint(note, path = '$.checkpoint.note') {
  const bad = (message) => new BundleVerificationError('checkpoint_format', path, message);
  if (typeof note !== 'string' || note.length > 4000)
    throw bad('A checkpoint is a signed note of at most 4000 characters');
  const separator = note.lastIndexOf('\n\n');
  if (separator < 0) throw bad('A signed note has an empty line before its signatures');
  const text = note.slice(0, separator + 1);
  const lines = text.split('\n');
  if (lines.length !== 4 || lines[3] !== '') throw bad('A checkpoint is three lines: an origin, a count and a root');
  const [origin, count, root] = lines;
  if (!origin || /[\s+]/.test(origin) || /\p{Cc}/u.test(origin) || !COUNT.test(count) || !HASH64.test(root))
    throw bad('A checkpoint is three lines: an origin, a count and a root');
  const signatureLines = note.slice(separator + 2).split('\n');
  if (signatureLines.pop() !== '' || !signatureLines.length || signatureLines.length > 16)
    throw bad('A signed note ends with 1 to 16 signature lines');
  const signatures = signatureLines.map((line) => {
    const match = /^— (\S+) ([A-Za-z0-9+/]+={0,2})$/.exec(line);
    const bytes = match ? Buffer.from(match[2], 'base64') : null;
    if (!bytes || bytes.toString('base64') !== match[2] || bytes.length < 5)
      throw bad('A signature line is not in the signed note form');
    return { name: match[1], keyId: bytes.subarray(0, 4), signature: bytes.subarray(4) };
  });
  return { text, origin, treeSize: BigInt(count), rootHash: Buffer.from(root, 'base64'), signatures };
}

/**
 * Checks a checkpoint's log signature against the keys given and reads the time the same key stated. Returns the key
 * that signed and the time; fails with checkpoint_key when no given key is the one in a signature line, and with
 * checkpoint_signature when a line under a given key does not verify.
 */
export function verifyCheckpointSignature(checkpoint, keys, path = '$.checkpoint.note') {
  const message = Buffer.from(checkpoint.text, 'utf8');
  let named = false;
  for (const raw of keys) {
    const id = keyId(checkpoint.origin, LOG_SIGNATURE, raw);
    const lines = checkpoint.signatures.filter((line) => line.name === checkpoint.origin && line.keyId.equals(id));
    if (!lines.length) continue;
    named = true;
    const key = publicKeyObject(raw);
    if (!lines.some((line) => line.signature.length === 64 && verifyBytes(null, message, key, line.signature)))
      continue;
    let signedAt = null;
    let clockName = null;
    for (const line of checkpoint.signatures) {
      if (line.signature.length !== 72 || !line.keyId.equals(keyId(line.name, COSIGNATURE, raw))) continue;
      const time = line.signature.readBigUInt64BE(0);
      const stated = Buffer.from(`cosignature/v1\ntime ${time}\n${checkpoint.text}`, 'utf8');
      if (time <= 253402300799n && verifyBytes(null, stated, key, line.signature.subarray(8))) {
        signedAt = Number(time);
        clockName = line.name;
        break;
      }
    }
    return { publicKey: raw, signedAt, clockName };
  }
  throw new BundleVerificationError(
    named ? 'checkpoint_signature' : 'checkpoint_key',
    path,
    named
      ? 'The checkpoint’s signature does not verify under the key given'
      : 'The checkpoint is not signed by any key given: it was signed by another key',
  );
}

/**
 * Public keys from what a checker holds: the key in base64, a PEM public key, or the text or JSON of the
 * deployment's keys page, which may hold several.
 */
export function readPublicKeys(text) {
  const keys = [];
  const add = (raw) => {
    if (raw.length === 32 && !keys.some((key) => key.equals(raw))) keys.push(raw);
  };
  const source = String(text);
  for (const match of source.matchAll(/-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----/g)) {
    try {
      const jwk = createPublicKey({
        key: Buffer.from(match[1].replace(/\s+/g, ''), 'base64'),
        format: 'der',
        type: 'spki',
      }).export({ format: 'jwk' });
      if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') add(Buffer.from(jwk.x, 'base64url'));
    } catch {}
  }
  for (const match of source.matchAll(/(?<![A-Za-z0-9+/=])([A-Za-z0-9+/]{43}=)(?![A-Za-z0-9+/=])/g)) {
    // A SHA-256 in base64 has the same shape as a key; only a line that says "key" or the bare value is taken.
    const line = source.slice(source.lastIndexOf('\n', match.index) + 1, match.index);
    if (line.trim() === '' || /key/i.test(line)) add(Buffer.from(match[1], 'base64'));
  }
  return keys;
}

// --- A time-stamp token, read and not trusted ---

const SHA256_OID = '2.16.840.1.101.3.4.2.1';
const SIGNED_DATA_OID = '1.2.840.113549.1.7.2';
const TST_INFO_OID = '1.2.840.113549.1.9.16.1.4';
class Unreadable extends Error {}

function element(bytes, at, depth) {
  if (depth > 16) throw new Unreadable('It is nested deeper than a time-stamp is');
  if (at + 2 > bytes.length) throw new Unreadable('It ends in the middle of a field');
  const tag = bytes[at];
  if ((tag & 0x1f) === 0x1f) throw new Unreadable('It uses a field tag this reading does not take');
  let length = bytes[at + 1];
  let start = at + 2;
  if (length === 0x80) throw new Unreadable('It uses a length without an end, which DER does not allow');
  if (length > 0x80) {
    const count = length - 0x80;
    if (count > 3 || start + count > bytes.length) throw new Unreadable('A field is longer than a time-stamp is');
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + bytes[start + index];
    start += count;
  }
  if (start + length > bytes.length) throw new Unreadable('A field runs past the end');
  return { tag, content: bytes.subarray(start, start + length), next: start + length };
}
function children(parent, depth) {
  const found = [];
  for (let at = 0; at < parent.length;) {
    const child = element(parent, at, depth);
    found.push(child);
    at = child.next;
  }
  return found;
}
function expectTag(found, tag, what) {
  if (!found || found.tag !== tag) throw new Unreadable(`It has no ${what} where one belongs`);
  return found;
}
function oid(content) {
  if (!content.length || content[content.length - 1] & 0x80) throw new Unreadable('An identifier is cut short');
  const values = [];
  let value = 0;
  for (const byte of content) {
    value = value * 128 + (byte & 0x7f);
    if (value > Number.MAX_SAFE_INTEGER / 128) throw new Unreadable('An identifier is too long');
    if (!(byte & 0x80)) {
      values.push(value);
      value = 0;
    }
  }
  // The first two parts share the first value: 0.x and 1.x below 80, 2.x from 80 on.
  const [head, ...rest] = values;
  const first = Math.min(2, Math.floor(head / 40));
  return [first, head - first * 40, ...rest].join('.');
}

/**
 * Reads a TimeStampResp as far as what it stamped and when. It accepts at most 65,536 bytes of DER with definite
 * lengths, nested no deeper than 16: a status of 0 or 1; a token that is signed data (1.2.840.113549.1.7.2) whose
 * encapsulated content is a TSTInfo (1.2.840.113549.1.9.16.1.4) in one primitive octet string; a TSTInfo of
 * version 1 with a SHA-256 imprint of 32 bytes, a serial number and a GeneralizedTime ending in Z. Certificates,
 * revocation lists and signer information are stepped over unread. Anything else throws, and is reported as not
 * checked, never as failed.
 */
export function readTimestamp(bytes) {
  if (bytes.length > 65536) throw new Unreadable('It is larger than 65,536 bytes');
  const response = expectTag(element(bytes, 0, 0), 0x30, 'answer');
  if (response.next !== bytes.length) throw new Unreadable('Bytes follow the answer');
  const [statusInfo, token] = children(response.content, 1);
  const status = expectTag(
    children(expectTag(statusInfo, 0x30, 'status').content, 2)[0],
    0x02,
    'status number',
  ).content;
  if (status.length !== 1 || status[0] > 1) throw new Unreadable('The authority did not grant the time-stamp');
  const [contentType, content] = children(expectTag(token, 0x30, 'token').content, 2);
  if (oid(expectTag(contentType, 0x06, 'content type').content) !== SIGNED_DATA_OID)
    throw new Unreadable('Its token is not signed data');
  const signedData = expectTag(children(expectTag(content, 0xa0, 'token content').content, 3)[0], 0x30, 'signed data');
  const encapsulated = expectTag(children(signedData.content, 4)[2], 0x30, 'encapsulated content');
  const [encapsulatedType, encapsulatedContent] = children(encapsulated.content, 5);
  if (oid(expectTag(encapsulatedType, 0x06, 'content type').content) !== TST_INFO_OID)
    throw new Unreadable('Its token does not hold time-stamp information');
  const octets = expectTag(
    children(expectTag(encapsulatedContent, 0xa0, 'time-stamp information').content, 6)[0],
    0x04,
    'time-stamp information in one piece',
  );
  const info = expectTag(element(octets.content, 0, 7), 0x30, 'time-stamp information');
  const [version, policy, messageImprint, serial, time, ...rest] = children(info.content, 8);
  const versionNumber = expectTag(version, 0x02, 'version').content;
  if (versionNumber.length !== 1 || versionNumber[0] !== 1) throw new Unreadable('It is not version 1');
  const [algorithm, hashed] = children(expectTag(messageImprint, 0x30, 'imprint').content, 9);
  const [algorithmId, parameters, ...extra] = children(expectTag(algorithm, 0x30, 'imprint algorithm').content, 10);
  if (
    oid(expectTag(algorithmId, 0x06, 'imprint algorithm').content) !== SHA256_OID ||
    (parameters && (parameters.tag !== 0x05 || parameters.content.length)) ||
    extra.length
  )
    throw new Unreadable('Its imprint is not a SHA-256 digest');
  const imprint = expectTag(hashed, 0x04, 'imprint').content;
  if (imprint.length !== 32) throw new Unreadable('Its imprint is not 32 bytes');
  const serialNumber = expectTag(serial, 0x02, 'serial number').content;
  if (serialNumber.length > 21) throw new Unreadable('Its serial number is longer than 20 bytes');
  const stated = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,9}))?Z$/.exec(
    expectTag(time, 0x18, 'time').content.toString('latin1'),
  );
  const at = stated
    ? new Date(
        `${stated[1]}-${stated[2]}-${stated[3]}T${stated[4]}:${stated[5]}:${stated[6]}.${(stated[7] ?? '0').padEnd(3, '0').slice(0, 3)}Z`,
      )
    : null;
  if (!at || Number.isNaN(at.getTime())) throw new Unreadable('Its time is not a UTC time ending in Z');
  const accuracy = rest.find((field) => field.tag === 0x30);
  const seconds = accuracy ? children(accuracy.content, 9).find((field) => field.tag === 0x02) : undefined;
  return {
    policy: oid(expectTag(policy, 0x06, 'policy').content),
    imprint: Buffer.from(imprint),
    serial: serialNumber.toString('hex'),
    time: at.toISOString(),
    ...(seconds && seconds.content.length <= 4
      ? { accuracySeconds: seconds.content.readUIntBE(0, seconds.content.length) }
      : {}),
  };
}

/** readTimestamp, with a token it does not accept given back as the reason and not thrown. */
export function tryReadTimestamp(bytes) {
  try {
    return { reading: readTimestamp(bytes) };
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return { reason: error.message };
  }
}

/** The SHA-256 a time-stamp token over a signed checkpoint is about: the digest of the note's bytes. */
export function checkpointImprint(note) {
  return sha256(Buffer.from(note, 'utf8'));
}

/** The RFC 6962 leaf hash of an entry hash given in hex, and the hash of two nodes. */
export const journalLeafHash = (entryHashHex) => leafHash(Buffer.from(entryHashHex, 'hex'));
export const journalNodeHash = nodeHash;

// --- The proof ---

const fail = (code, path, message) => new BundleVerificationError(code, path, message);
const hashes = (list, path) => {
  requireValue(
    Array.isArray(list) && list.length <= 63 && list.every((item) => typeof item === 'string' && HASH64.test(item)),
    'checkpoint_format',
    path,
    'An audit path is at most 63 hashes in base64',
  );
  return list.map((item) => Buffer.from(item, 'base64'));
};

function shape(proof) {
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  requireValue(
    object(proof) &&
      proof.format === JOURNAL_PROOF_FORMAT &&
      typeof proof.tenantId === 'string' &&
      object(proof.export) &&
      typeof proof.export.format === 'string' &&
      typeof proof.export.id === 'string' &&
      DIGEST.test(proof.export.manifestDigest ?? '') &&
      object(proof.checkpoint) &&
      (proof.issue === null || object(proof.issue)) &&
      Array.isArray(proof.positions) &&
      proof.positions.length <= 2048 &&
      proof.positions.every(object) &&
      Array.isArray(proof.notCovered) &&
      proof.notCovered.every(object) &&
      Array.isArray(proof.timestamps) &&
      proof.timestamps.length <= 8 &&
      proof.timestamps.every(object),
    'checkpoint_format',
    '$',
    `The file is not a journal proof (${JOURNAL_PROOF_FORMAT})`,
  );
}

/** A kept checkpoint against the proof's: both signed by a given key, one origin, and the larger only adding to the smaller. */
function checkKept(kept, index, proofCheckpoint, keys) {
  const path = `$.keptCheckpoints[${index}]`;
  let checkpoint;
  let signed;
  try {
    checkpoint = parseCheckpoint(kept.note, path);
    signed = verifyCheckpointSignature(checkpoint, keys, path);
  } catch (error) {
    if (!(error instanceof BundleVerificationError)) throw error;
    throw fail('checkpoint_consistency', path, `A kept checkpoint could not be relied on: ${error.message}`);
  }
  if (checkpoint.origin !== proofCheckpoint.origin)
    throw fail('checkpoint_consistency', path, 'A kept checkpoint is of another journal than the proof’s checkpoint');
  const [first, second] =
    checkpoint.treeSize <= proofCheckpoint.treeSize ? [checkpoint, proofCheckpoint] : [proofCheckpoint, checkpoint];
  // The signed time is printed as every other time in the result is; the seconds stay beside it for comparing.
  const signedSeconds = signed.signedAt;
  const result = {
    treeSize: checkpoint.treeSize.toString(),
    signedAt: signedSeconds === null ? null : new Date(signedSeconds * 1000).toISOString(),
    consistency: 'shown',
  };
  if (first.treeSize === second.treeSize) {
    if (!first.rootHash.equals(second.rootHash))
      throw fail(
        'checkpoint_consistency',
        path,
        'A kept checkpoint counts the same entries and has another head: the journal was rebuilt',
      );
    return { checkpoint, result, signedSeconds };
  }
  if (kept.consistency === undefined || kept.consistency === null)
    return { checkpoint: null, result: { ...result, consistency: 'not_given' }, signedSeconds };
  const proof = hashes(kept.consistency, `${path}.consistency`);
  if (!verifyConsistency(first.treeSize, second.treeSize, first.rootHash, second.rootHash, proof))
    throw fail(
      'checkpoint_consistency',
      path,
      'The later checkpoint did not only add to the earlier one: the journal was rebuilt between them, or the consistency proof is for other sizes',
    );
  return { checkpoint, result, signedSeconds };
}

/**
 * Checks a journal proof against what an export states.
 *
 * expected: { tenantId, manifestDigest, issueRequired, positions: [{ sequence, entryHash, streamId?, receivedAt? }] }
 * options:  { keys: Buffer[], kept: [{ note, consistency? }] }
 *
 * Throws BundleVerificationError naming the failed check. Returns what was shown: the checkpoint, the key, how many
 * positions were proved, each time-stamp as read, each kept checkpoint, and what is still not shown.
 */
export function verifyJournalProof(proof, expected, options = {}) {
  const keys = options.keys ?? [];
  shape(proof);
  const checkpoint = parseCheckpoint(proof.checkpoint.note);
  requireValue(
    checkpoint.treeSize > 0n,
    'checkpoint_format',
    '$.checkpoint.note',
    'A checkpoint counts at least one entry',
  );
  const signed = keys.length ? verifyCheckpointSignature(checkpoint, keys) : null;
  requireValue(
    proof.tenantId === expected.tenantId && proof.export.manifestDigest === expected.manifestDigest,
    'checkpoint_issue',
    '$.export',
    'The proof is for another export or another organization than this file',
  );
  const included = (item, path) => {
    requireValue(COUNT.test(item.leafIndex ?? ''), 'checkpoint_format', `${path}.leafIndex`, 'A leaf index is a count');
    return verifyInclusion(
      BigInt(item.leafIndex),
      checkpoint.treeSize,
      leafHash(Buffer.from(item.entryHash, 'hex')),
      hashes(item.inclusion, `${path}.inclusion`),
      checkpoint.rootHash,
    );
  };
  /** Each entry the checks below place in the tree, with its leaf and its time of receipt when the export carries it. */
  const placed = [];
  if (proof.issue) {
    const issue = proof.issue;
    let envelope;
    try {
      envelope = parseStrictJson(issue.canonicalEnvelope, '$.issue.canonicalEnvelope');
    } catch {
      throw fail('checkpoint_issue', '$.issue.canonicalEnvelope', 'The issue entry’s envelope is not strict JSON');
    }
    const named = envelope?.payload?.manifestDigest ?? envelope?.payload?.manifestSha256;
    requireValue(
      canonicalize(envelope) === issue.canonicalEnvelope &&
        envelope.tenantId === expected.tenantId &&
        typeof envelope.streamId === 'string' &&
        COUNT.test(envelope.sequence ?? '') &&
        DIGEST.test(issue.entryHash ?? '') &&
        /^(?:[a-f0-9]{64})?$/.test(issue.previousHash ?? 'x') &&
        entryHash(
          envelope.tenantId,
          envelope.streamId,
          BigInt(envelope.sequence),
          issue.previousHash,
          sha256(issue.canonicalEnvelope).toString('hex'),
        ) === issue.entryHash,
      'checkpoint_issue',
      '$.issue',
      'The journal entry that records the export’s issue does not recompute, or is of another organization',
    );
    requireValue(
      named === expected.manifestDigest,
      'checkpoint_issue',
      '$.issue.canonicalEnvelope',
      'The journal entry that records the issue names another manifest digest than this file’s: the file was changed after it was issued, or the proof is of another export',
    );
    requireValue(
      included(issue, '$.issue'),
      'checkpoint_issue',
      '$.issue.inclusion',
      'The issue entry is not under the checkpoint',
    );
    placed.push({
      leafIndex: BigInt(issue.leafIndex),
      receivedAt: envelope.receivedAt,
      what: 'the entry that records the issue',
    });
  } else
    requireValue(
      !expected.issueRequired,
      'checkpoint_issue',
      '$.issue',
      'The proof carries no journal entry that records this export’s issue',
    );
  const offered = new Map();
  proof.positions.forEach((position, index) => {
    const path = `$.positions[${index}]`;
    requireValue(
      typeof position.streamId === 'string' &&
        COUNT.test(position.sequence ?? '') &&
        DIGEST.test(position.entryHash ?? '') &&
        DIGEST.test(position.envelopeDigest ?? '') &&
        /^(?:[a-f0-9]{64})?$/.test(position.previousHash ?? 'x'),
      'checkpoint_format',
      path,
      'A position is a stream, a sequence and its hashes',
    );
    offered.set(`${position.sequence} ${position.entryHash}`, { position, path });
  });
  let proved = 0;
  expected.positions.forEach((stated, index) => {
    const found = offered.get(`${stated.sequence} ${stated.entryHash}`);
    if (!found) {
      const refused = proof.notCovered.find(
        (item) => item.sequence === stated.sequence && item.entryHash === stated.entryHash,
      );
      throw fail(
        'checkpoint_position',
        `$.statedPositions[${index}]`,
        refused && typeof refused.reason === 'string'
          ? `A journal position this file states is not under the checkpoint: ${refused.reason}`
          : 'The proof leaves out a journal position this file states, or proves another entry at that position',
      );
    }
    const { position, path } = found;
    requireValue(
      (stated.streamId === undefined || stated.streamId === position.streamId) &&
        entryHash(
          expected.tenantId,
          position.streamId,
          BigInt(position.sequence),
          position.previousHash,
          position.envelopeDigest,
        ) === position.entryHash,
      'checkpoint_position',
      path,
      'The proof’s entry is not of this organization, stream and sequence',
    );
    requireValue(
      included(position, path),
      'checkpoint_position',
      `${path}.inclusion`,
      'The proof does not lead from this position to the checkpoint’s head',
    );
    proved += 1;
    placed.push({
      leafIndex: BigInt(position.leafIndex),
      receivedAt: stated.receivedAt,
      what: `the entry at sequence ${stated.sequence} of stream ${position.streamId}`,
    });
  });
  const kept = [];
  if ((options.kept ?? []).length && !keys.length)
    throw fail(
      'checkpoint_key',
      '$.keptCheckpoints',
      'A kept checkpoint needs a public key (--checkpoint-key) to verify',
    );
  (options.kept ?? []).forEach((item, index) => {
    const { checkpoint: earlier, result, signedSeconds } = checkKept(item, index, checkpoint, keys);
    kept.push(result);
    if (!earlier || signedSeconds === null) return;
    for (const entry of placed) {
      const received = typeof entry.receivedAt === 'string' ? Date.parse(entry.receivedAt) : NaN;
      if (entry.leafIndex >= earlier.treeSize && received < (signedSeconds - BACKDATING_TOLERANCE_SECONDS) * 1000)
        throw fail(
          'checkpoint_backdated',
          `$.keptCheckpoints[${index}]`,
          `${entry.what[0].toUpperCase()}${entry.what.slice(1)} states it was received at ${entry.receivedAt}, but a checkpoint you kept, signed at ${result.signedAt}, counts ${earlier.treeSize} entries and does not reach it: it was added to the journal after the time it states`,
        );
    }
  });
  const imprint = sha256(Buffer.from(proof.checkpoint.note, 'utf8'));
  const timestamps = proof.timestamps.map((item, index) => {
    const authority = typeof item.authority === 'string' ? item.authority : null;
    let bytes;
    let read;
    try {
      bytes = Buffer.from(String(item.responseBase64), 'base64');
      read = readTimestamp(bytes);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      return {
        status: 'not_checked',
        authority,
        reason: `The token is not in a form this verifier reads. ${error.message}.`,
      };
    }
    if (!read.imprint.equals(imprint))
      throw fail(
        'timestamp_imprint',
        `$.timestamps[${index}]`,
        'A time-stamp token in the proof is about another digest than this checkpoint’s',
      );
    const { imprint: _imprint, ...stated } = read;
    return { status: 'imprint_matches', authority, ...stated, authoritySignature: 'not_checked' };
  });
  const notChecked = [];
  if (!signed)
    notChecked.push(
      'No public key was given: the proofs lead to the checkpoint’s head, but nothing shows who signed it.',
    );
  notChecked.push(
    'That this is the only history the deployment signed. A checkpoint is one signed statement; whoever holds the key can sign another. Comparing it with checkpoints kept at other times or by other people shows a rewrite, and --kept-checkpoint does that for the ones you hold.',
  );
  if (kept.some((item) => item.consistency === 'not_given'))
    notChecked.push(
      'That a checkpoint you kept and this proof’s checkpoint are one history: no consistency proof was given for it (--consistency).',
    );
  if (timestamps.some((item) => item.status === 'imprint_matches'))
    notChecked.push(
      'The time-stamp authority’s own signature and certificate. The token is about this checkpoint and states the time shown; run the printed openssl command with a root certificate you trust.',
    );
  if (timestamps.some((item) => item.status === 'not_checked'))
    notChecked.push('A time-stamp token this verifier could not read: check it with the printed openssl command.');
  if (!timestamps.length)
    notChecked.push(
      'A time from outside the deployment: the signed time is the deployment’s own statement, and adds no independence.',
    );
  if (signed) notChecked.push('That the public key is the deployment’s: it is the key you gave.');
  return {
    status: signed ? 'verified' : 'unsigned',
    origin: checkpoint.origin,
    treeSize: checkpoint.treeSize.toString(),
    rootHash: checkpoint.rootHash.toString('base64'),
    signedAt: signed?.signedAt != null ? new Date(signed.signedAt * 1000).toISOString() : null,
    signedTimeIs: signed?.clockName
      ? `the deployment’s own statement, signed as ${signed.clockName}; not a witness`
      : 'not stated under a key given',
    publicKeySha256: signed ? sha256(signed.publicKey).toString('hex') : null,
    issue: proof.issue ? 'under_checkpoint' : 'none',
    positions: { stated: expected.positions.length, proved },
    timestamps,
    kept,
    notChecked,
  };
}

/** What an export says inside itself about checkpoints: one of the two statements, in their exact words. */
export function checkpointStatementProblem(statement) {
  const object = statement !== null && typeof statement === 'object' && !Array.isArray(statement);
  if (!object) return 'The manifest does not say where the journal’s checkpoints stood';
  const keys = Object.keys(statement).sort().join(',');
  if (statement.state === 'none')
    return keys === 'state,statement' && statement.statement === NO_CHECKPOINT_STATEMENT
      ? null
      : 'The manifest’s checkpoint statement is not the one a deployment without a signing key makes';
  if (statement.state !== 'proof_follows' || keys !== 'latest,origin,publicKeySha256,state,statement')
    return 'The manifest’s checkpoint statement is not one this format makes';
  if (
    statement.statement !== PROOF_FOLLOWS_STATEMENT ||
    !DIGEST.test(statement.publicKeySha256 ?? '') ||
    !(statement.origin === null || (typeof statement.origin === 'string' && statement.origin.length <= 255)) ||
    !(statement.latest === null || typeof statement.latest === 'string')
  )
    return 'The manifest’s checkpoint statement is not one this format makes';
  if (statement.latest !== null)
    try {
      parseCheckpoint(statement.latest, '$.manifest.checkpoint.latest');
    } catch {
      return 'The checkpoint the manifest carries is not a signed checkpoint';
    }
  return null;
}

/** What a result says when no proof was given, beside the export's own lines. */
export const NO_PROOF_NOT_CHECKED =
  'No journal proof was given: nothing shows that this export or its journal positions are under a checkpoint the deployment signed, or when its records existed.';

/**
 * The files `--write-timestamp` writes, and the command that checks each token: the checkpoint exactly as signed and
 * each token as the authority sent it.
 */
export function timestampFiles(proof) {
  const checkpoint = parseCheckpoint(proof.checkpoint.note);
  const name = `checkpoint-${checkpoint.treeSize}`;
  const files = [{ name: `${name}.txt`, bytes: Buffer.from(proof.checkpoint.note, 'utf8') }];
  const commands = [];
  proof.timestamps.forEach((item, index) => {
    const token = `${name}${proof.timestamps.length > 1 ? `-${index + 1}` : ''}.tsr`;
    files.push({ name: token, bytes: Buffer.from(String(item.responseBase64), 'base64') });
    commands.push(`openssl ts -verify -in ${token} -data ${name}.txt -CAfile AUTHORITY-ROOT.pem`);
  });
  return { files, commands };
}
