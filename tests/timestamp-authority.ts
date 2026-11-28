import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in RFC 3161 time-stamp authority for tests, built with Node's crypto alone: a root certificate, a
 * time-stamping certificate it issued, and answers shaped as a real authority's are. Each answer is a TimeStampResp
 * whose token is CMS signed data over a TSTInfo, with the signing certificate inside it and the signing-certificate
 * attributes `openssl ts -verify` asks for, so the files Ledger keeps can be checked with the standard tool.
 */

// --- DER ---

function tlv(tag: number, ...parts: Uint8Array[]): Buffer {
  const content = Buffer.concat(parts);
  const length = content.length;
  const header =
    length < 0x80 ? [tag, length] : length < 0x100 ? [tag, 0x81, length] : [tag, 0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from(header), content]);
}
const sequence = (...parts: Uint8Array[]) => tlv(0x30, ...parts);
const set = (...parts: Uint8Array[]) => tlv(0x31, ...[...parts].sort((a, b) => Buffer.compare(a, b)));
const octets = (bytes: Uint8Array) => tlv(0x04, bytes);
const NULL = tlv(0x05);
const TRUE = tlv(0x01, Buffer.from([0xff]));
function integer(value: number | Uint8Array): Buffer {
  const hex = typeof value === 'number' ? value.toString(16) : '';
  let bytes = typeof value === 'number' ? Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex') : Buffer.from(value);
  while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1);
  return tlv(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
}
function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes: number[] = [];
  for (const part of [first * 40 + second, ...rest]) {
    const group = [part & 0x7f];
    for (let value = part >> 7; value > 0; value >>= 7) group.unshift((value & 0x7f) | 0x80);
    bytes.push(...group);
  }
  return tlv(0x06, Buffer.from(bytes));
}
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, 'utf8'));
const bits = (bytes: Uint8Array, unused = 0) => tlv(0x03, Buffer.from([unused]), bytes);
const digits = (time: Date) => time.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const utcTime = (time: Date) => tlv(0x17, Buffer.from(`${digits(time).slice(2)}Z`, 'latin1'));
const generalizedTime = (time: Date) => tlv(0x18, Buffer.from(`${digits(time)}Z`, 'latin1'));
const explicit = (number: number, ...parts: Uint8Array[]) => tlv(0xa0 + number, ...parts);

const OID = {
  sha256: '2.16.840.1.101.3.4.2.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extendedKeyUsage: '2.5.29.37',
  timeStamping: '1.3.6.1.5.5.7.3.8',
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  /** An identifier under the arc reserved for examples in documents. */
  policy: '2.999.3161.1',
};
const sha256Algorithm = sequence(oid(OID.sha256), NULL);
const ecdsaAlgorithm = sequence(oid(OID.ecdsaWithSha256));
const name = (commonName: string) => sequence(tlv(0x31, sequence(oid(OID.commonName), utf8(commonName))));
const extension = (id: string, critical: boolean, value: Uint8Array) =>
  sequence(oid(id), ...(critical ? [TRUE] : []), octets(value));

interface Certificate {
  der: Buffer;
  issuer: Buffer;
  serial: Buffer;
}

function certificate(options: {
  subject: string;
  issuer: string;
  subjectKey: KeyObject;
  issuerKey: KeyObject;
  extensions: Buffer[];
}): Certificate {
  const serial = integer(Buffer.concat([Buffer.from([0x01]), randomBytes(8)]));
  const issuer = name(options.issuer);
  const now = Date.now();
  const tbs = sequence(
    explicit(0, integer(2)),
    serial,
    ecdsaAlgorithm,
    issuer,
    sequence(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 365 * 86_400_000))),
    name(options.subject),
    options.subjectKey.export({ type: 'spki', format: 'der' }),
    explicit(3, sequence(...options.extensions)),
  );
  return { der: sequence(tbs, ecdsaAlgorithm, bits(sign('sha256', tbs, options.issuerKey))), issuer, serial };
}

const pem = (der: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${der
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd()}\n-----END CERTIFICATE-----\n`;

export type AuthorityBehaviour =
  'grant' | 'reject' | 'another-digest' | 'another-nonce' | 'unavailable' | 'not-a-timestamp' | 'indefinite-length';

export interface TimestampAuthority {
  /** Where requests are sent. */
  url: string;
  /** The root certificate a checker trusts, as PEM: what `openssl ts -verify -CAfile` is given. */
  rootPem: string;
  /** What the next answers do; `grant` unless set. */
  behaviour: AuthorityBehaviour;
  /** The time the authority states; the present unless set. */
  time: Date | null;
  /** Every request received, as its bytes. */
  requests: Buffer[];
  /** A TimeStampResp over a digest, as the authority would answer a request for it. */
  answer(digest: Uint8Array, nonce?: Uint8Array | null): Buffer;
  close(): Promise<void>;
}

/** Reads a TimeStampReq as far as its digest and nonce. */
function readRequest(bytes: Buffer): { digest: Buffer; nonce: Buffer | null } {
  const field = (at: number) => {
    let length = bytes[at + 1]!;
    let start = at + 2;
    if (length > 0x80) {
      const count = length - 0x80;
      length = 0;
      for (let index = 0; index < count; index++) length = length * 256 + bytes[start + index]!;
      start += count;
    }
    return { tag: bytes[at]!, start, end: start + length };
  };
  const request = field(0);
  const version = field(request.start);
  const imprint = field(version.end);
  const algorithm = field(imprint.start);
  const digest = field(algorithm.end);
  let nonce: Buffer | null = null;
  for (let at = imprint.end; at < request.end;) {
    const next = field(at);
    if (next.tag === 0x02) nonce = bytes.subarray(next.start, next.end);
    at = next.end;
  }
  return { digest: bytes.subarray(digest.start, digest.end), nonce };
}

export async function startTimestampAuthority(): Promise<TimestampAuthority> {
  const rootKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signerKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const root = certificate({
    subject: 'Example Time-Stamp Root',
    issuer: 'Example Time-Stamp Root',
    subjectKey: rootKeys.publicKey,
    issuerKey: rootKeys.privateKey,
    extensions: [
      extension(OID.basicConstraints, true, sequence(TRUE)),
      extension(OID.keyUsage, true, bits(Buffer.from([0x06]), 1)),
    ],
  });
  const signer = certificate({
    subject: 'Example Time-Stamp Authority',
    issuer: 'Example Time-Stamp Root',
    subjectKey: signerKeys.publicKey,
    issuerKey: rootKeys.privateKey,
    extensions: [
      extension(OID.keyUsage, true, bits(Buffer.from([0x80]), 7)),
      extension(OID.extendedKeyUsage, true, sequence(oid(OID.timeStamping))),
    ],
  });
  let serial = 1;
  const authority: TimestampAuthority = {
    url: '',
    rootPem: pem(root.der),
    behaviour: 'grant',
    time: null,
    requests: [],
    answer(digest, nonce = null) {
      const info = sequence(
        integer(1),
        oid(OID.policy),
        sequence(sha256Algorithm, octets(digest)),
        integer(serial++),
        generalizedTime(authority.time ?? new Date()),
        sequence(integer(1)),
        ...(nonce ? [integer(nonce)] : []),
      );
      const attribute = (id: string, value: Uint8Array) => sequence(oid(id), tlv(0x31, value));
      const attributes = [
        attribute(OID.contentType, oid(OID.tstInfo)),
        attribute(OID.messageDigest, octets(createHash('sha256').update(info).digest())),
        attribute(
          OID.signingCertificate,
          sequence(sequence(sequence(octets(createHash('sha1').update(signer.der).digest())))),
        ),
        attribute(
          OID.signingCertificateV2,
          sequence(sequence(sequence(octets(createHash('sha256').update(signer.der).digest())))),
        ),
      ].sort((a, b) => Buffer.compare(a, b));
      const signerInfo = sequence(
        integer(1),
        sequence(signer.issuer, signer.serial),
        sha256Algorithm,
        tlv(0xa0, ...attributes),
        ecdsaAlgorithm,
        octets(sign('sha256', set(...attributes), signerKeys.privateKey)),
      );
      const token = sequence(
        oid(OID.signedData),
        explicit(
          0,
          sequence(
            integer(3),
            tlv(0x31, sha256Algorithm),
            sequence(oid(OID.tstInfo), explicit(0, octets(info))),
            tlv(0xa0, signer.der),
            tlv(0x31, signerInfo),
          ),
        ),
      );
      return sequence(sequence(integer(0)), token);
    },
    close: async () => undefined,
  };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      authority.requests.push(body);
      const { behaviour } = authority;
      if (behaviour === 'unavailable') {
        response.writeHead(503).end();
        return;
      }
      const asked = readRequest(body);
      const answer =
        behaviour === 'reject'
          ? sequence(sequence(integer(2)))
          : behaviour === 'not-a-timestamp'
            ? Buffer.from('<html>Not a time-stamp</html>')
            : behaviour === 'indefinite-length'
              ? Buffer.from([0x30, 0x80, 0x02, 0x01, 0x00, 0x00, 0x00])
              : authority.answer(
                  behaviour === 'another-digest' ? createHash('sha256').update('another').digest() : asked.digest,
                  behaviour === 'another-nonce' ? Buffer.from([0x01, 0x02, 0x03]) : asked.nonce,
                );
      response.writeHead(200, { 'content-type': 'application/timestamp-reply' }).end(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  authority.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tsr`;
  authority.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return authority;
}
