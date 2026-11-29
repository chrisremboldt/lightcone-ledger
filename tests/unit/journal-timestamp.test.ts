import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  readTimestampResponse,
  requestTimestamp,
  timestampImprint,
  timestampNonce,
  timestampRequest,
  TimestampUnreadable,
} from '../../packages/domain/src/journal-timestamps.js';
import { checkpointSettings, whyWords } from '../../packages/domain/src/journal-checkpoints.js';
import { ed25519Signer } from '../../packages/integrity/src/index.js';
import { generateKeyPairSync } from 'node:crypto';
import { startTimestampAuthority, type TimestampAuthority } from '../timestamp-authority.js';
import { ToyJournal, toySigner } from './journal-proof-fixture.js';

// Asking a time-stamp authority for a token over a signed checkpoint, against a stand-in authority that answers as a
// real one does: a granted token with its certificate, a refusal, and the answers a deployment must not keep.
describe('a time from outside: asking a time-stamp authority', () => {
  let authority: TimestampAuthority;
  const journal = new ToyJournal('toy-tenant');
  journal.append('toy-stream', 'toy.entry', {}, '2026-11-02T10:00:00.000Z');
  const note = journal.note(toySigner(), '2026-11-02T11:00:00.000Z');
  const ask = () => requestTimestamp(authority.url, note, { httpAllowed: true });

  beforeAll(async () => {
    authority = await startTimestampAuthority();
  });
  afterAll(() => authority.close());

  test('sends only a digest and a nonce, and keeps a granted token about that digest byte for byte', async () => {
    authority.behaviour = 'grant';
    authority.time = new Date('2026-11-02T11:00:05.250Z');
    const call = await ask();
    if (call.outcome !== 'kept') throw new Error(call.reason);
    expect(call.reading).toMatchObject({
      status: 0,
      policy: '2.999.3161.1',
      time: new Date('2026-11-02T11:00:05.000Z'),
    });
    expect(call.reading.imprint.equals(timestampImprint(note))).toBe(true);
    expect(readTimestampResponse(call.response).serial).toBe(call.reading.serial);
    // The request is a TimeStampReq of about 70 bytes: version 1, the SHA-256 imprint, the nonce, certReq true.
    const request = authority.requests.at(-1)!;
    expect(request.length).toBeLessThan(80);
    expect(request.includes(timestampImprint(note))).toBe(true);
    expect(request.includes(Buffer.from(call.reading.nonce!, 'hex'))).toBe(true);
    expect(request.subarray(-3).toString('hex')).toBe('0101ff');
    // Nothing of the checkpoint itself is in it: no origin, no count.
    expect(request.includes(Buffer.from('ledger.example.org'))).toBe(false);
    expect(timestampRequest(timestampImprint(note), timestampNonce()).length).toBe(request.length);
  });

  test('keeps nothing when the authority refuses, is not there, or answers about something else', async () => {
    const reasons: Record<string, RegExp> = {
      reject: /was not kept\. The authority did not grant the time-stamp/,
      unavailable: /answered 503/,
      'another-digest': /about another digest than the one sent/,
      'another-nonce': /does not repeat the nonce that was sent/,
      'not-a-timestamp': /was not kept/,
      'indefinite-length': /was not kept\. It uses a length without an end/,
    };
    for (const [behaviour, reason] of Object.entries(reasons)) {
      authority.behaviour = behaviour as TimestampAuthority['behaviour'];
      expect(await ask(), behaviour).toEqual({ outcome: 'failed', reason: expect.stringMatching(reason) });
    }
    authority.behaviour = 'grant';
    expect(await requestTimestamp(authority.url, note, { httpAllowed: false })).toEqual({
      outcome: 'failed',
      reason: 'The time-stamp authority’s address must begin with https://',
    });
    expect(await requestTimestamp('http://127.0.0.1:9/tsr', note, { httpAllowed: true })).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/Could not (reach|ask) the time-stamp authority/),
    });
  });

  test('reads no more of an answer than what it stamped and when, and refuses what it does not know', () => {
    const digest = timestampImprint(note);
    const answer = authority.answer(digest);
    expect(readTimestampResponse(answer).imprint.equals(digest)).toBe(true);
    // The certificate and the signature after the stamped content are stepped over: changing them changes nothing read.
    const tail = Buffer.from(answer);
    tail[tail.length - 1] = tail[tail.length - 1]! ^ 0xff;
    expect(readTimestampResponse(tail).imprint.equals(digest)).toBe(true);
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from([0x30]),
      Buffer.concat([answer, Buffer.from([0])]),
      answer.subarray(0, 60),
    ])
      expect(() => readTimestampResponse(bytes)).toThrow(TimestampUnreadable);
  });
});

describe('the deployment’s checkpoint settings', () => {
  const key = generateKeyPairSync('ed25519').privateKey;
  const inline = key.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const publicKey = ed25519Signer(key.export({ format: 'pem', type: 'pkcs8' })).publicKey.toString('base64');

  test('no key, no checkpoints; a key signs under the origin that must come with it', () => {
    expect(checkpointSettings({})).toBeNull();
    expect(() => checkpointSettings({ LEDGER_CHECKPOINT_KEY: inline })).toThrow(/LEDGER_CHECKPOINT_ORIGIN/);
    const settings = checkpointSettings({
      LEDGER_CHECKPOINT_KEY: inline,
      LEDGER_CHECKPOINT_ORIGIN: 'ledger.example.org',
      LEDGER_TIMESTAMP_URL: 'https://timestamp.example.org/tsr',
      LEDGER_ENV: 'staging',
    })!;
    expect(settings.current.toString('base64')).toBe(publicKey);
    expect(settings.signing).toMatchObject({
      origin: 'ledger.example.org',
      intervalSeconds: 3600,
      timestampUrl: 'https://timestamp.example.org/tsr',
    });
    expect(settings.signing!.signers).toHaveLength(1);
  });

  test('an API given only the public key publishes it and never signs', () => {
    const settings = checkpointSettings({
      LEDGER_CHECKPOINT_PUBLIC_KEY: publicKey,
      LEDGER_CHECKPOINT_ORIGIN: 'ledger.example.org',
      LEDGER_CHECKPOINT_RETIRED_KEYS: `${toySigner().publicKey.toString('base64')}, ${toySigner().publicKey.toString('base64')}`,
    })!;
    expect(settings.signing).toBeNull();
    expect(settings.retired).toHaveLength(2);
  });

  test('refuses a setting that is not what it should be, naming it', () => {
    const base = { LEDGER_CHECKPOINT_KEY: inline, LEDGER_CHECKPOINT_ORIGIN: 'ledger.example.org' };
    expect(() =>
      checkpointSettings({ ...base, LEDGER_CHECKPOINT_KEY: Buffer.from('not a key').toString('base64') }),
    ).toThrow(/LEDGER_CHECKPOINT_KEY/);
    expect(() => checkpointSettings({ ...base, LEDGER_CHECKPOINT_ORIGIN: 'https://ledger.example.org' })).toThrow(
      /LEDGER_CHECKPOINT_ORIGIN is a name/,
    );
    expect(() =>
      checkpointSettings({ ...base, LEDGER_CHECKPOINT_PUBLIC_KEY: toySigner().publicKey.toString('base64') }),
    ).toThrow(/not the public key of the signing key/);
    expect(() => checkpointSettings({ ...base, LEDGER_CHECKPOINT_MINUTES: '0' })).toThrow(/LEDGER_CHECKPOINT_MINUTES/);
    expect(() =>
      checkpointSettings({ ...base, LEDGER_TIMESTAMP_URL: 'http://timestamp.example.org', LEDGER_ENV: 'staging' }),
    ).toThrow(/LEDGER_TIMESTAMP_URL.*https/);
    expect(() => checkpointSettings({ ...base, LEDGER_CHECKPOINT_RETIRED_KEYS: 'short' })).toThrow(
      /LEDGER_CHECKPOINT_RETIRED_KEYS/,
    );
  });
});

describe('the reason kept with a failed attempt, as the end of a statement on screen', () => {
  test('it is closed with a full stop whether or not the kept words end in one', () => {
    expect(whyWords('The time-stamp authority answered 503')).toBe(' The time-stamp authority answered 503.');
    expect(whyWords('The answer was not kept. It was not a reply.')).toBe(
      ' The answer was not kept. It was not a reply.',
    );
    expect(whyWords(null)).toBe('');
    expect(whyWords('  ')).toBe('');
  });
});
