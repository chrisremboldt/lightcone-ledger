import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { canonicalize, entryHash, sha256, type NoteSigner } from '../../packages/integrity/src/index.js';
import { startTimestampAuthority, type TimestampAuthority } from '../timestamp-authority.js';
import { ToyJournal, toySigner } from './journal-proof-fixture.js';

const TENANT = 'tenant-example-ridge-survey';
const JOURNAL_ID = '5f3a9c0e7b2d4a61';

interface Stored {
  id: string;
  note: string;
}

/**
 * A made-up organization's database as the check's query prints it: its entries, stream heads, tree, leaves and
 * stored checkpoints. A test changes the lines the way someone with the database would, and runs the command.
 */
function database(journal: ToyJournal, stored: Stored[], tokens: { checkpoint: string; response: Buffer }[] = []) {
  const heads = new Map<string, { sequence: string; entry: string }>();
  for (const entry of journal.entries) heads.set(entry.stream, { sequence: entry.sequence, entry: entry.entry });
  return [
    ...journal.entries.map((entry) => ({
      kind: 'event',
      tenant: TENANT,
      id: entry.id,
      stream: entry.stream,
      sequence: entry.sequence,
      previous: entry.previous,
      entry: entry.entry,
      digest: entry.digest,
      encoding: 'ledger.v6.sha256.jcs.1',
      envelope: entry.envelope,
      received: entry.received,
    })),
    ...[...heads].map(([stream, head]) => ({
      kind: 'head',
      tenant: TENANT,
      stream,
      name: `name-of:${stream}`,
      ...head,
    })),
    { kind: 'tree', tenant: TENANT, journal: JOURNAL_ID },
    ...journal.entries.map((entry) => ({
      kind: 'leaf',
      tenant: TENANT,
      index: String(entry.leafIndex),
      id: entry.id,
      stream: entry.stream,
      sequence: entry.sequence,
      entry: entry.entry,
    })),
    ...stored.map((item) => ({ kind: 'checkpoint', tenant: TENANT, ...item })),
    ...tokens.map((item) => ({
      kind: 'token',
      tenant: TENANT,
      checkpoint: item.checkpoint,
      response: item.response.toString('base64').replace(/(.{76})/g, '$1\n'),
    })),
  ];
}

describe('checking a journal against checkpoints kept outside the deployment', () => {
  let folder: string;
  let authority: TimestampAuthority;
  let signer: NoteSigner;
  let journal: ToyJournal;
  let stored: Stored[];
  const day = (number: number, time = '10:00:00') => `2026-11-${String(number).padStart(2, '0')}T${time}.000Z`;

  function check(lines: object[], args: string[] = ['--kept', folder, '--checkpoint-key', join(folder, 'keys.txt')]) {
    const run = spawnSync(process.execPath, ['tools/verifier/journal-check.mjs', ...args], {
      input: lines.map((line) => JSON.stringify(line)).join('\n'),
      encoding: 'utf8',
    });
    return { status: run.status, result: JSON.parse(run.stdout) };
  }

  beforeAll(async () => {
    authority = await startTimestampAuthority();
    signer = toySigner();
    journal = new ToyJournal(TENANT);
    stored = [];
    folder = mkdtempSync(join(tmpdir(), 'ledger-journal-check-'));
    writeFileSync(join(folder, 'keys.txt'), `Public key (base64): ${signer.publicKey.toString('base64')}\n`);
    // Five days of entries in two streams, with a checkpoint at the end of each day; the second and fourth were
    // also kept outside.
    for (let number = 1; number <= 5; number++) {
      for (let index = 0; index < 4; index++)
        journal.append(index % 2 ? 'stream-a' : 'stream-b', 'toy.entry', { number, index }, day(number));
      const note = journal.note(signer, day(number, '23:00:00'));
      stored.push({ id: `checkpoint-${number}`, note });
      if (number === 2 || number === 4) writeFileSync(join(folder, `kept-${number}.txt`), note);
    }
  });
  afterAll(async () => {
    await authority.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a journal that agrees with every stored and kept checkpoint', () => {
    const token = {
      checkpoint: 'checkpoint-3',
      response: authority.answer(createHash('sha256').update(stored[2]!.note, 'utf8').digest()),
    };
    expect(check(database(journal, stored, [token]))).toEqual({
      status: 0,
      result: {
        status: 'verified',
        organizations: 1,
        entries: 20,
        leaves: 20,
        tokens: 1,
        tokensNotRead: 0,
        refusedStreams: 0,
        checkpoints: { stored: 5, kept: 2 },
        notChecked: [expect.stringMatching(/time-stamp authority’s own signature and certificate/)],
      },
    });
    // Without kept checkpoints or a key it says what it could not show.
    const alone = check(database(journal, stored), []);
    expect(alone.status).toBe(0);
    expect(alone.result.notChecked).toEqual([
      expect.stringMatching(/No public key was given/),
      expect.stringMatching(/No checkpoint kept outside the deployment was given.*agrees with itself/),
    ]);
    // A token kept for a checkpoint that is about another one.
    const wrong = { checkpoint: 'checkpoint-4', response: token.response };
    expect(check(database(journal, stored, [wrong]))).toMatchObject({
      status: 1,
      result: { code: 'timestamp_imprint' },
    });
  });

  test('an entry changed and chained again: the exact entry, because the tree counted another', () => {
    const lines = database(journal, stored) as any[];
    const event = lines.find((line) => line.kind === 'event' && line.stream === 'stream-b' && line.sequence === '10');
    event.envelope = canonicalize({ ...JSON.parse(event.envelope), payload: { rewritten: true } });
    event.digest = sha256(event.envelope);
    event.entry = entryHash(TENANT, 'stream-b', 10, event.previous, event.digest);
    lines.find((line) => line.kind === 'head' && line.stream === 'stream-b').entry = event.entry;
    expect(check(lines)).toEqual({
      status: 1,
      result: {
        status: 'failed',
        code: 'journal_leaf',
        message: expect.stringMatching(/changed after it was counted/),
        firstDisagreement: { organization: TENANT, stream: 'name-of:stream-b', sequence: '10', leafIndex: 18 },
      },
    });
    // Changed without chaining it again, the chain itself says so.
    const careless = database(journal, stored) as any[];
    careless.find((line) => line.kind === 'event' && line.stream === 'stream-a' && line.sequence === '3').digest =
      sha256('x');
    expect(check(careless)).toMatchObject({
      status: 1,
      result: { code: 'journal_chain', firstDisagreement: { stream: 'name-of:stream-a', sequence: '3' } },
    });
  });

  test('a journal rewritten with its tree: the range between the last kept checkpoint that matches and the first that does not', () => {
    // The entry at leaf 9 (the third day) is rewritten and its leaf with it; the stored checkpoints from that day on
    // were deleted and signed again by a worker that knew no better. Only the kept ones disagree.
    const rewritten = new ToyJournal(TENANT);
    for (let number = 1; number <= 5; number++)
      for (let index = 0; index < 4; index++)
        rewritten.append(
          index % 2 ? 'stream-a' : 'stream-b',
          'toy.entry',
          { number, index, ...(number === 3 && index === 1 ? { changed: true } : {}) },
          day(number),
        );
    const resigned = stored.map((item, index) =>
      index < 2 ? item : { id: item.id, note: rewritten.note(signer, day(index + 1, '23:00:00'), (index + 1) * 4) },
    );
    expect(check(database(rewritten, resigned), [])).toMatchObject({ status: 0, result: { status: 'verified' } });
    expect(check(database(rewritten, resigned))).toEqual({
      status: 1,
      result: {
        status: 'failed',
        code: 'journal_head',
        message: expect.stringMatching(/first 16 entries no longer give the head of a checkpoint kept in kept-4\.txt/),
        organization: TENANT,
        checkpoint: { treeSize: 16, signedAt: day(4, '23:00:00') },
        // The kept checkpoint of the second day still matches: the change is after 8, and leaf 9 it is. The stored
        // checkpoint of the third day matches too, but it was signed again over the rewritten journal, which is why
        // what the stored ones say is given apart, with its condition.
        firstDisagreement: {
          organization: TENANT,
          afterEntries: 8,
          upToEntries: 16,
          leafIndexes: '8 to 15',
          storedCheckpointsSay: { afterEntries: 12, unless: expect.stringMatching(/could also sign checkpoints/) },
        },
      },
    });
    // With the stored checkpoints left as they were signed, the first that no longer matches is the third day's:
    // the change is in that day's entries.
    expect(check(database(rewritten, stored))).toMatchObject({
      status: 1,
      result: {
        code: 'journal_head',
        message: expect.stringMatching(/a checkpoint stored in the database/),
        firstDisagreement: { afterEntries: 8, upToEntries: 12, leafIndexes: '8 to 11' },
      },
    });
  });

  test('recent entries deleted: fewer entries than a kept checkpoint counts', () => {
    const shorter = new ToyJournal(TENANT);
    for (let number = 1; number <= 3; number++)
      for (let index = 0; index < 4; index++)
        shorter.append(index % 2 ? 'stream-a' : 'stream-b', 'toy.entry', { number, index }, day(number));
    expect(check(database(shorter, stored.slice(0, 3)))).toMatchObject({
      status: 1,
      result: {
        code: 'journal_shorter',
        message: expect.stringMatching(/holds 12 entries, fewer than the 16 a checkpoint kept in kept-4\.txt counts/),
        firstDisagreement: { afterEntries: 12, upToEntries: 16 },
      },
    });
  });

  test('a backdated entry: one that states a time before a checkpoint that does not cover it', () => {
    const later = new ToyJournal(TENANT);
    for (const entry of journal.entries)
      later.append(entry.stream, 'toy.entry', JSON.parse(entry.envelope).payload, entry.received);
    // Added after the fifth day's checkpoint, stating the second day.
    later.append('stream-a', 'toy.entry', { backdated: true }, day(2));
    expect(check(database(later, stored))).toMatchObject({
      status: 1,
      result: {
        code: 'journal_backdated',
        message: expect.stringMatching(
          /states it was received at 2026-11-02T10:00:00.000Z.*signed at 2026-11-05T23:00:00.000Z, counts 20 entries/,
        ),
        firstDisagreement: { stream: 'name-of:stream-a', sequence: '11', leafIndex: 20 },
      },
    });
    // The same entry stating the time it was added contradicts nothing.
    const honest = new ToyJournal(TENANT);
    for (const entry of journal.entries)
      honest.append(entry.stream, 'toy.entry', JSON.parse(entry.envelope).payload, entry.received);
    honest.append('stream-a', 'toy.entry', { backdated: false }, day(6));
    expect(check(database(honest, stored)).status).toBe(0);
    // The backdated entry left out of the tree altogether: older than the newest checkpoint, and never counted.
    const uncounted = (database(later, stored) as any[]).filter(
      (line) => !(line.kind === 'leaf' && line.index === '20'),
    );
    expect(check(uncounted)).toMatchObject({
      status: 1,
      result: {
        code: 'journal_uncounted',
        message: 'A journal entry older than the newest checkpoint was never counted into the tree',
        firstDisagreement: { stream: 'name-of:stream-a', sequence: '11' },
      },
    });
    // The same for the entry that states the time it was added: newer than every checkpoint, it only waits its turn.
    const waiting = (database(honest, stored) as any[]).filter(
      (line) => !(line.kind === 'leaf' && line.index === '20'),
    );
    expect(check(waiting).status).toBe(0);
    // A kept file named as the client saves a checkpoint that is no signed checkpoint is named, not passed over.
    writeFileSync(
      join(folder, 'checkpoint-000000000009-20261109T100000Z.json'),
      'three lines\nthat are not\na checkpoint\n',
    );
    try {
      expect(check(database(journal, stored))).toMatchObject({
        status: 1,
        result: {
          code: 'checkpoint_format',
          message: expect.stringMatching(/checkpoint-000000000009-20261109T100000Z\.json is not a signed checkpoint/),
        },
      });
    } finally {
      rmSync(join(folder, 'checkpoint-000000000009-20261109T100000Z.json'));
    }
  });

  test('a checkpoint another key signed, kept or stored, is not one to check against', () => {
    const other = toySigner();
    const forged = [...stored.slice(0, 4), { id: 'checkpoint-5', note: journal.note(other, day(5, '23:00:00')) }];
    expect(check(database(journal, forged))).toMatchObject({
      status: 1,
      result: {
        code: 'checkpoint_key',
        message: expect.stringMatching(/stored in the database of 20 entries.*another key/),
      },
    });
  });

  test('fails when a kept checkpoint names a journal the database no longer holds, or when an envelope is erased', () => {
    const replaced = database(journal, stored) as any[];
    replaced.find((line) => line.kind === 'tree').journal = 'deadbeefcafebabe';
    expect(check(replaced)).toMatchObject({
      status: 1,
      result: { status: 'failed', code: 'checkpoint_journal_mismatch' },
    });
    const erased = database(journal, stored) as any[];
    erased.find((line) => line.kind === 'event' && line.stream === 'stream-a' && line.sequence === '1').envelope = null;
    expect(check(erased)).toMatchObject({
      status: 1,
      result: { status: 'failed', code: 'journal_chain' },
    });
  });
});
