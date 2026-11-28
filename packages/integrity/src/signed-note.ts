import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from 'node:crypto';

/**
 * A checkpoint as the C2SP tlog-checkpoint and signed-note formats write one: three lines (an origin, the number of
 * leaves, the root in base64), an empty line, and signature lines. The log signs the three lines with Ed25519
 * (signature type 0x01). The deployment's statement of time is a cosignature/v1 line (type 0x04) under a key name of
 * its own, over "cosignature/v1", a "time" line and the three lines.
 */

export const NOTE_LOG_SIGNATURE = 0x01;
export const NOTE_COSIGNATURE = 0x04;
const DASH = '—';

export interface CheckpointBody {
  origin: string;
  treeSize: number;
  rootHash: Buffer;
}
/** Signs with one Ed25519 key; a key service can stand behind it. */
export interface NoteSigner {
  /** The 32-byte public key. */
  publicKey: Buffer;
  sign(message: Uint8Array): Buffer;
}
export interface NoteSignature {
  name: string;
  keyId: Buffer;
  signature: Buffer;
}

/** A key name or an origin: not empty, at most 255 bytes, no space, plus sign or control character. */
export function noteNameProblem(name: string): string | undefined {
  if (!name || Buffer.byteLength(name, 'utf8') > 255) return 'It must be 1 to 255 bytes long';
  if (/[\s+\p{Cc}]/u.test(name)) return 'It may hold no space, plus sign or control character';
  return undefined;
}

export function checkpointBody(body: CheckpointBody): string {
  const problem = noteNameProblem(body.origin);
  if (problem) throw new Error(`The checkpoint's origin is not usable: ${problem}`);
  if (!Number.isSafeInteger(body.treeSize) || body.treeSize < 0) throw new Error('The tree size is not a count');
  if (body.rootHash.length !== 32) throw new Error('The root hash is not 32 bytes');
  return `${body.origin}\n${body.treeSize}\n${body.rootHash.toString('base64')}\n`;
}

/** The first four bytes of SHA-256(key name, a newline, the signature type, the public key). */
export function noteKeyId(name: string, type: number, publicKey: Uint8Array): Buffer {
  return createHash('sha256')
    .update(name, 'utf8')
    .update(Buffer.from([0x0a, type]))
    .update(publicKey)
    .digest()
    .subarray(0, 4);
}

const cosignedMessage = (time: number, body: string) => `cosignature/v1\ntime ${time}\n${body}`;
const line = (name: string, bytes: Buffer) => `${DASH} ${name} ${bytes.toString('base64')}\n`;

/**
 * The signed note of a checkpoint: the log's signature by each signer (two while a key is being replaced), then the
 * first signer's statement of time under the clock's name.
 */
export function signCheckpoint(
  body: CheckpointBody,
  options: { signers: readonly NoteSigner[]; clockName: string; time: number },
): string {
  const text = checkpointBody(body);
  const clockProblem = noteNameProblem(options.clockName);
  if (clockProblem) throw new Error(`The clock's key name is not usable: ${clockProblem}`);
  if (!options.signers.length) throw new Error('A checkpoint needs a signer');
  if (!Number.isSafeInteger(options.time) || options.time < 0) throw new Error('The time is not seconds since 1970');
  const message = Buffer.from(text, 'utf8');
  let note = `${text}\n`;
  for (const signer of options.signers)
    note += line(
      body.origin,
      Buffer.concat([noteKeyId(body.origin, NOTE_LOG_SIGNATURE, signer.publicKey), signer.sign(message)]),
    );
  const clock = options.signers[0]!;
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(options.time));
  note += line(
    options.clockName,
    Buffer.concat([
      noteKeyId(options.clockName, NOTE_COSIGNATURE, clock.publicKey),
      time,
      clock.sign(Buffer.from(cosignedMessage(options.time, text), 'utf8')),
    ]),
  );
  return note;
}

/** Splits a signed note into its text and its signature lines; throws on anything that is not one. */
export function parseSignedNote(note: string): { text: string; signatures: NoteSignature[] } {
  const separator = note.lastIndexOf('\n\n');
  if (separator < 0) throw new Error('A signed note has an empty line before its signatures');
  const text = note.slice(0, separator + 1);
  const lines = note.slice(separator + 2).split('\n');
  if (lines.pop() !== '' || !lines.length) throw new Error('A signed note ends with its signature lines');
  const signatures = lines.map((entry) => {
    const match = /^— (\S+) ([A-Za-z0-9+/]+={0,2})$/.exec(entry);
    if (!match) throw new Error('A signature line is not in the signed note form');
    const bytes = Buffer.from(match[2]!, 'base64');
    if (bytes.toString('base64') !== match[2] || bytes.length < 5) throw new Error('A signature is not base64');
    return { name: match[1]!, keyId: bytes.subarray(0, 4), signature: bytes.subarray(4) };
  });
  return { text, signatures };
}

export function parseCheckpointBody(text: string): CheckpointBody {
  const lines = text.split('\n');
  if (lines.length !== 4 || lines[3] !== '') throw new Error('A checkpoint is three lines');
  const [origin, count, root] = lines as [string, string, string, string];
  if (noteNameProblem(origin) || !/^(?:0|[1-9]\d{0,15})$/.test(count)) throw new Error('A checkpoint is three lines');
  const rootHash = Buffer.from(root, 'base64');
  if (rootHash.length !== 32 || rootHash.toString('base64') !== root)
    throw new Error("A checkpoint's root is 32 bytes in base64");
  return { origin, treeSize: Number(count), rootHash };
}

/** The public key as Node holds it, from its 32 bytes. */
export function ed25519PublicKey(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error('An Ed25519 public key is 32 bytes');
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') },
    format: 'jwk',
  });
}
/** The 32 bytes of an Ed25519 key's public half. */
export function ed25519RawPublicKey(key: KeyObject): Buffer {
  const jwk = (key.type === 'private' ? createPublicKey(key) : key).export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x) throw new Error('The key is not an Ed25519 key');
  return Buffer.from(jwk.x, 'base64url');
}
/** A signer from a private key given as PKCS#8, PEM text or DER bytes. */
export function ed25519Signer(privateKey: string | Uint8Array): NoteSigner {
  const key =
    typeof privateKey === 'string'
      ? createPrivateKey(privateKey)
      : createPrivateKey({ key: Buffer.from(privateKey), format: 'der', type: 'pkcs8' });
  return { publicKey: ed25519RawPublicKey(key), sign: (message) => signBytes(null, message, key) };
}

export interface VerifiedCheckpoint extends CheckpointBody {
  /** The key, of those given, whose log signature verified. */
  publicKey: Buffer;
  /** The time the same key stated, in seconds since 1970, when the note carries its cosignature. */
  signedAt: number | null;
  /** The key name the time was stated under. */
  clockName: string | null;
}

/**
 * Checks a checkpoint's log signature against the keys given, and reads the time the same key stated. Returns null
 * when no given key signed it; throws when the note is not a checkpoint.
 */
export function verifyCheckpoint(note: string, publicKeys: readonly Uint8Array[]): VerifiedCheckpoint | null {
  const { text, signatures } = parseSignedNote(note);
  const body = parseCheckpointBody(text);
  const message = Buffer.from(text, 'utf8');
  for (const raw of publicKeys) {
    const key = ed25519PublicKey(raw);
    const logId = noteKeyId(body.origin, NOTE_LOG_SIGNATURE, raw);
    const signed = signatures.some(
      (entry) =>
        entry.name === body.origin &&
        entry.keyId.equals(logId) &&
        entry.signature.length === 64 &&
        verifyBytes(null, message, key, entry.signature),
    );
    if (!signed) continue;
    let signedAt: number | null = null;
    let clockName: string | null = null;
    for (const entry of signatures) {
      if (entry.signature.length !== 72 || !entry.keyId.equals(noteKeyId(entry.name, NOTE_COSIGNATURE, raw))) continue;
      const time = Number(entry.signature.readBigUInt64BE(0));
      if (!Number.isSafeInteger(time)) continue;
      if (verifyBytes(null, Buffer.from(cosignedMessage(time, text), 'utf8'), key, entry.signature.subarray(8))) {
        signedAt = time;
        clockName = entry.name;
        break;
      }
    }
    return { ...body, publicKey: Buffer.from(raw), signedAt, clockName };
  }
  return null;
}

/**
 * What a checkpoint states, read without checking any signature: for showing a note beside its own text, never for
 * relying on it. The time is the one its cosignature line carries, when it has one.
 */
export function readCheckpoint(note: string): CheckpointBody & { signedAt: number | null } {
  const { text, signatures } = parseSignedNote(note);
  const stated = signatures.find((entry) => entry.signature.length === 72);
  const time = stated ? Number(stated.signature.readBigUInt64BE(0)) : null;
  return { ...parseCheckpointBody(text), signedAt: time !== null && Number.isSafeInteger(time) ? time : null };
}
