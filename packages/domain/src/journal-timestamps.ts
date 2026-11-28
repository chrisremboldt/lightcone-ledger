import { createHash, randomBytes } from 'node:crypto';

/**
 * A time from outside (docs/design/journal-checkpoints.md): asking an RFC 3161 time-stamp authority for a token over
 * the SHA-256 of a signed checkpoint, and reading of its answer only what binds it to that checkpoint. The answer is
 * kept as received. The authority's signature and certificate are not checked here: that is for whoever relies on
 * the token, with `openssl ts -verify` and a root certificate of their choosing.
 */

/** The address of the time-stamp authority, or the reason it cannot be asked. */
export function timestampAddressProblem(address: string, httpAllowed: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'The time-stamp authority’s address is not an address';
  }
  if (url.protocol !== 'https:' && !(httpAllowed && url.protocol === 'http:'))
    return 'The time-stamp authority’s address must begin with https://';
  return undefined;
}

export const TIMESTAMP_TIMEOUT_MS = 10_000;
/** The largest answer kept, in bytes. */
export const TIMESTAMP_MAX_BYTES = 65_536;
const SHA256_OID = '2.16.840.1.101.3.4.2.1';
const SIGNED_DATA_OID = '1.2.840.113549.1.7.2';
const TST_INFO_OID = '1.2.840.113549.1.9.16.1.4';

function tlv(tag: number, content: Uint8Array): Buffer {
  const length = content.length;
  const header =
    length < 0x80 ? [tag, length] : length < 0x100 ? [tag, 0x81, length] : [tag, 0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from(header), content]);
}

/** The digest an authority is asked to stamp: the SHA-256 of the signed note's bytes. */
export function timestampImprint(note: string): Buffer {
  return createHash('sha256').update(note, 'utf8').digest();
}

/** A fresh nonce for one request: eight bytes that read as a positive integer in the shortest form. */
export function timestampNonce(): Buffer {
  const nonce = randomBytes(8);
  nonce[0] = (nonce[0]! & 0x7f) | 0x01;
  return nonce;
}

/** A TimeStampReq: version 1, a SHA-256 imprint, a nonce, and certReq so that the token carries its certificate. */
export function timestampRequest(imprint: Uint8Array, nonce: Uint8Array): Buffer {
  if (imprint.length !== 32) throw new Error('The imprint is a SHA-256 digest');
  const algorithm = tlv(
    0x30,
    Buffer.concat([tlv(0x06, Buffer.from('608648016503040201', 'hex')), tlv(0x05, Buffer.alloc(0))]),
  );
  return tlv(
    0x30,
    Buffer.concat([
      tlv(0x02, Buffer.from([1])),
      tlv(0x30, Buffer.concat([algorithm, tlv(0x04, imprint)])),
      tlv(0x02, nonce),
      tlv(0x01, Buffer.from([0xff])),
    ]),
  );
}

/** What a time-stamp answer says about what it stamped. Nothing here is a check of who signed it. */
export interface TimestampReading {
  /** 0 granted, 1 granted with modifications. */
  status: number;
  policy: string;
  /** The 32 bytes the token is about. */
  imprint: Buffer;
  /** The serial number, in hex. */
  serial: string;
  time: Date;
  /** The nonce the token repeats, in hex, when it repeats one. */
  nonce: string | null;
}
/** The answer is not one of the shapes this reading accepts; the message says which part. */
export class TimestampUnreadable extends Error {}

interface Element {
  tag: number;
  content: Buffer;
  next: number;
}
function element(bytes: Buffer, at: number, depth: number): Element {
  if (depth > 16) throw new TimestampUnreadable('It is nested deeper than a time-stamp is');
  if (at + 2 > bytes.length) throw new TimestampUnreadable('It ends in the middle of a field');
  const tag = bytes[at]!;
  if ((tag & 0x1f) === 0x1f) throw new TimestampUnreadable('It uses a field tag this reading does not take');
  let length = bytes[at + 1]!;
  let start = at + 2;
  if (length === 0x80) throw new TimestampUnreadable('It uses a length without an end, which DER does not allow');
  if (length > 0x80) {
    const count = length - 0x80;
    if (count > 3 || start + count > bytes.length)
      throw new TimestampUnreadable('A field is longer than a time-stamp is');
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + bytes[start + index]!;
    start += count;
  }
  if (start + length > bytes.length) throw new TimestampUnreadable('A field runs past the end');
  return { tag, content: bytes.subarray(start, start + length), next: start + length };
}
function children(parent: Buffer, depth: number): Element[] {
  const found: Element[] = [];
  for (let at = 0; at < parent.length;) {
    const child = element(parent, at, depth);
    found.push(child);
    at = child.next;
  }
  return found;
}
function expect(found: Element | undefined, tag: number, what: string): Element {
  if (!found || found.tag !== tag) throw new TimestampUnreadable(`It has no ${what} where one belongs`);
  return found;
}
function oid(content: Buffer): string {
  if (!content.length || content[content.length - 1]! & 0x80)
    throw new TimestampUnreadable('An identifier is cut short');
  const values: number[] = [];
  let value = 0;
  for (const byte of content) {
    value = value * 128 + (byte & 0x7f);
    if (value > Number.MAX_SAFE_INTEGER / 128) throw new TimestampUnreadable('An identifier is too long');
    if (!(byte & 0x80)) {
      values.push(value);
      value = 0;
    }
  }
  // The first two parts share the first value: 0.x and 1.x below 80, 2.x from 80 on.
  const [head, ...rest] = values as [number, ...number[]];
  const first = Math.min(2, Math.floor(head / 40));
  return [first, head - first * 40, ...rest].join('.');
}
function generalizedTime(content: Buffer): Date {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,9}))?Z$/.exec(content.toString('latin1'));
  const time = match
    ? new Date(
        `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${(match[7] ?? '0').padEnd(3, '0').slice(0, 3)}Z`,
      )
    : null;
  if (!time || Number.isNaN(time.getTime())) throw new TimestampUnreadable('Its time is not a UTC time ending in Z');
  return time;
}

/**
 * Reads a TimeStampResp as far as what it stamped and when: at most 65,536 bytes of DER with definite lengths, a
 * status of granted, a signed-data token whose content is a TSTInfo of version 1 with a SHA-256 imprint. Certificates
 * and signer information are stepped over unread. Throws TimestampUnreadable for anything else.
 */
export function readTimestampResponse(bytes: Uint8Array): TimestampReading {
  const all = Buffer.from(bytes);
  if (all.length > TIMESTAMP_MAX_BYTES) throw new TimestampUnreadable('It is larger than 65,536 bytes');
  const response = expect(element(all, 0, 0), 0x30, 'answer');
  if (response.next !== all.length) throw new TimestampUnreadable('Bytes follow the answer');
  const [statusInfo, token] = children(response.content, 1);
  const status = expect(children(expect(statusInfo, 0x30, 'status').content, 2)[0], 0x02, 'status number').content;
  if (status.length !== 1 || status[0]! > 1)
    throw new TimestampUnreadable('The authority did not grant the time-stamp');
  const [contentType, content] = children(expect(token, 0x30, 'token').content, 2);
  if (oid(expect(contentType, 0x06, 'content type').content) !== SIGNED_DATA_OID)
    throw new TimestampUnreadable('Its token is not signed data');
  const signedData = expect(children(expect(content, 0xa0, 'token content').content, 3)[0], 0x30, 'signed data');
  const encapsulated = expect(children(signedData.content, 4)[2], 0x30, 'encapsulated content');
  const [encapsulatedType, encapsulatedContent] = children(encapsulated.content, 5);
  if (oid(expect(encapsulatedType, 0x06, 'content type').content) !== TST_INFO_OID)
    throw new TimestampUnreadable('Its token does not hold time-stamp information');
  const octets = expect(
    children(expect(encapsulatedContent, 0xa0, 'time-stamp information').content, 6)[0],
    0x04,
    'time-stamp information in one piece',
  );
  const info = expect(element(octets.content, 0, 7), 0x30, 'time-stamp information');
  const [version, policy, messageImprint, serial, time, ...rest] = children(info.content, 8);
  const versionNumber = expect(version, 0x02, 'version').content;
  if (versionNumber.length !== 1 || versionNumber[0] !== 1) throw new TimestampUnreadable('It is not version 1');
  const [algorithm, hashed] = children(expect(messageImprint, 0x30, 'imprint').content, 9);
  const [algorithmId, parameters, ...extra] = children(expect(algorithm, 0x30, 'imprint algorithm').content, 10);
  if (
    oid(expect(algorithmId, 0x06, 'imprint algorithm').content) !== SHA256_OID ||
    (parameters && (parameters.tag !== 0x05 || parameters.content.length)) ||
    extra.length
  )
    throw new TimestampUnreadable('Its imprint is not a SHA-256 digest');
  const imprint = expect(hashed, 0x04, 'imprint').content;
  if (imprint.length !== 32) throw new TimestampUnreadable('Its imprint is not 32 bytes');
  const serialNumber = expect(serial, 0x02, 'serial number').content;
  if (serialNumber.length > 21) throw new TimestampUnreadable('Its serial number is longer than 20 bytes');
  const nonce = rest.find((field) => field.tag === 0x02);
  return {
    status: status[0]!,
    policy: oid(expect(policy, 0x06, 'policy').content),
    imprint: Buffer.from(imprint),
    serial: serialNumber.toString('hex'),
    time: generalizedTime(expect(time, 0x18, 'time').content),
    nonce: nonce ? nonce.content.toString('hex') : null,
  };
}

/** What asking an authority came to, as it is kept. */
export type TimestampCall =
  { outcome: 'kept'; response: Buffer; reading: TimestampReading } | { outcome: 'failed'; reason: string };

class TooLarge extends Error {}
async function boundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);

/**
 * Asks an authority for a token over a signed note, with a time limit, no redirect and a bound on the answer, and
 * keeps the answer only when it grants a token about the digest that was sent and repeats the nonce. Only the digest
 * and the nonce leave the deployment.
 */
export async function requestTimestamp(
  address: string,
  note: string,
  options: { httpAllowed: boolean; fetch?: typeof fetch; timeoutMs?: number } = { httpAllowed: false },
): Promise<TimestampCall> {
  const problem = timestampAddressProblem(address, options.httpAllowed);
  if (problem) return { outcome: 'failed', reason: problem };
  const timeoutMs = options.timeoutMs ?? TIMESTAMP_TIMEOUT_MS;
  const imprint = timestampImprint(note);
  const nonce = timestampNonce();
  try {
    const answer = await (options.fetch ?? fetch)(address, {
      method: 'POST',
      headers: {
        'content-type': 'application/timestamp-query',
        accept: 'application/timestamp-reply',
        'user-agent': 'Ledger checkpoints',
      },
      body: new Uint8Array(timestampRequest(imprint, nonce)),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (answer.status >= 300 && answer.status < 400) {
      await answer.body?.cancel();
      return { outcome: 'failed', reason: 'The time-stamp authority answered with a redirect, which is not followed' };
    }
    if (answer.status < 200 || answer.status > 299) {
      await answer.body?.cancel();
      return { outcome: 'failed', reason: `The time-stamp authority answered ${answer.status}` };
    }
    const response = await boundedBody(answer, TIMESTAMP_MAX_BYTES);
    let reading: TimestampReading;
    try {
      reading = readTimestampResponse(response);
    } catch (error) {
      if (!(error instanceof TimestampUnreadable)) throw error;
      return {
        outcome: 'failed',
        reason: `The time-stamp authority’s answer was not kept. ${error.message}`.slice(0, 300),
      };
    }
    if (!reading.imprint.equals(imprint))
      return {
        outcome: 'failed',
        reason: 'The time-stamp authority’s token is about another digest than the one sent',
      };
    if (reading.nonce !== nonce.toString('hex'))
      return { outcome: 'failed', reason: 'The time-stamp authority’s token does not repeat the nonce that was sent' };
    return { outcome: 'kept', response, reading };
  } catch (error) {
    if (error instanceof TooLarge)
      return {
        outcome: 'failed',
        reason: 'The time-stamp authority’s answer was larger than 64 KiB, so it was not kept',
      };
    const failure = error as { name?: string; code?: string; cause?: { code?: string; name?: string } };
    const code = failure?.cause?.code ?? failure?.code;
    if (
      failure?.name === 'TimeoutError' ||
      failure?.cause?.name === 'TimeoutError' ||
      code === 'UND_ERR_CONNECT_TIMEOUT'
    )
      return {
        outcome: 'failed',
        reason: `The time-stamp authority did not answer within ${Math.round(timeoutMs / 1000)} seconds`,
      };
    if (code && UNREACHABLE.has(code))
      return { outcome: 'failed', reason: `Could not reach the time-stamp authority (${code})` };
    if (code?.startsWith('ERR_TLS') || code?.includes('CERT'))
      return { outcome: 'failed', reason: 'The time-stamp authority’s certificate was refused' };
    return { outcome: 'failed', reason: 'Could not ask the time-stamp authority' };
  }
}
