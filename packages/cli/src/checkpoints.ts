import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalCheckpoint } from '@ledger/contracts';
import { verifyCheckpoint, verifyMerkleConsistency } from '@ledger/integrity';
import { RefusalError, UsageError, type Context, type Output } from './commands.js';
import { plural } from './format.js';

/**
 * Keeping signed checkpoints of the organization's journal somewhere the Ledger server cannot write
 * (docs/design/journal-checkpoints.md). `checkpoints key` saves the deployment's public keys into a folder;
 * `checkpoints save` downloads every checkpoint made since the newest one there, checks each one's signature against
 * those keys and that each only added to the one before it, and saves nothing that does not. Run this way, the
 * folder is a witness of the operator's own.
 */

const KEYS_FILE = 'keys.txt';
const CHECKPOINT_FILE = /^checkpoint-\d{12}-\d{8}T\d{6}Z\.json$/;

function folderOf(folder: string | undefined): string {
  if (!folder) throw new UsageError('--folder is required: a folder the Ledger server cannot write.');
  return folder;
}

/** `checkpoints key`: the deployment's public keys, saved as keys.txt to check every later checkpoint against. */
export async function saveCheckpointKeys(context: Context, options: { folder?: string }): Promise<Output> {
  const folder = folderOf(options.folder);
  const read = await context.client.journalKeys();
  if (!read.keys.length) throw new RefusalError(`${read.statement} There is no key to save.`);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, KEYS_FILE);
  const lines = [
    'Ledger: the public keys this deployment signs journal checkpoints with',
    `Name it signs under: ${read.origin}`,
    '',
    ...read.keys.flatMap((key) => [
      key.state === 'current' ? 'Current key' : 'Retired key',
      `  Public key (base64): ${key.publicKey}`,
      `  SHA-256 of the key:  ${key.sha256}`,
      '',
    ]),
  ];
  if (existsSync(file)) {
    const held = publicKeys(readFileSync(file, 'utf8'));
    const gone = held.filter((key) => !read.keys.some((item) => item.publicKey === key.toString('base64')));
    // A key that was in the folder and is no longer published is not dropped: what it signed is still checked with it.
    if (gone.length)
      throw new RefusalError(
        `${file} holds ${plural(gone.length, 'key')} this Ledger no longer publishes, so it was left as it is. A deployment lists every key it signed with before; ask whoever looks after the server what changed before you replace the file.`,
      );
  }
  writeFileSync(file, `${lines.join('\n')}\n`);
  return {
    data: { file, keys: read.keys.map((key) => ({ sha256: key.sha256, state: key.state })) },
    lines: [
      `Saved ${plural(read.keys.length, 'public key')} to ${file}.`,
      'Print it and keep it with your backup notes. Checkpoints are checked against the keys in this file, so it must stay somewhere the Ledger server cannot write.',
    ],
  };
}

function publicKeys(text: string): Buffer[] {
  return [...text.matchAll(/Public key \(base64\): ([A-Za-z0-9+/]{43}=)/g)].map((match) =>
    Buffer.from(match[1]!, 'base64'),
  );
}

interface Kept {
  file: string;
  origin: string;
  treeSize: number;
  rootHash: Buffer;
  signedAt: string;
}

function keptCheckpoints(folder: string, keys: readonly Buffer[]): Kept[] {
  const kept: Kept[] = [];
  for (const file of readdirSync(folder)
    .filter((name) => CHECKPOINT_FILE.test(name))
    .sort()) {
    let checkpoint: JournalCheckpoint;
    try {
      checkpoint = JSON.parse(readFileSync(join(folder, file), 'utf8')) as JournalCheckpoint;
    } catch {
      throw new RefusalError(
        `${file} in the folder is not a saved checkpoint. Nothing was saved; leave the folder as it is.`,
      );
    }
    const verified = typeof checkpoint.note === 'string' ? verifyCheckpoint(checkpoint.note, keys) : null;
    if (!verified || verified.signedAt === null)
      throw new RefusalError(
        `${file} in the folder is not signed by a key in ${KEYS_FILE}. Nothing was saved; leave the folder as it is.`,
      );
    kept.push({
      file,
      origin: verified.origin,
      treeSize: verified.treeSize,
      rootHash: verified.rootHash,
      signedAt: new Date(verified.signedAt * 1000).toISOString(),
    });
  }
  return kept.sort((left, right) => left.signedAt.localeCompare(right.signedAt) || left.treeSize - right.treeSize);
}

const fileName = (checkpoint: Kept) =>
  `checkpoint-${String(checkpoint.treeSize).padStart(12, '0')}-${checkpoint.signedAt.replace(/[-:]/g, '').slice(0, 15)}Z.json`;

/**
 * `checkpoints save`: every checkpoint made since the newest one in the folder, each checked before it is saved. A
 * checkpoint that is not signed by a kept key, or does not only add to the one before it, stops the command: it and
 * everything after it are left unsaved, and what is in the folder is never changed.
 */
export async function saveCheckpoints(context: Context, options: { folder?: string }): Promise<Output> {
  const folder = folderOf(options.folder);
  const keysFile = join(folder, KEYS_FILE);
  if (!existsSync(keysFile))
    throw new RefusalError(
      `${keysFile} is not there. Run "pnpm ledger checkpoints key --folder ${folder}" once first: checkpoints are checked against the keys it saves.`,
    );
  const keys = publicKeys(readFileSync(keysFile, 'utf8'));
  if (!keys.length) throw new RefusalError(`${keysFile} holds no public key. Nothing was saved.`);
  const kept = keptCheckpoints(folder, keys);
  let last = kept.at(-1);
  const saved: Kept[] = [];
  // Asked for from the newest one kept, at or after its time: one already in the folder must match what is kept.
  const held = new Map(kept.map((item) => [item.file, item]));
  for (let since = last?.signedAt ?? '1970-01-01T00:00:00.000Z'; ;) {
    const page = await context.client.journalCheckpoints({ since, limit: 100 });
    let moved = false;
    for (const checkpoint of page.checkpoints) {
      const verified = verifyCheckpoint(checkpoint.note, keys);
      const stop = (why: string) =>
        new RefusalError(
          `not consistent: the checkpoint of ${checkpoint.treeSize} entries signed at ${checkpoint.signedAt} ${why}. It was not saved${saved.length ? `, after ${plural(saved.length, 'checkpoint')} that ${saved.length === 1 ? 'was' : 'were'}` : ''}. Delete and replace nothing in ${folder}, and ask whoever looks after the server what changed.`,
        );
      if (!verified || verified.signedAt === null) throw stop(`is not signed by a key in ${KEYS_FILE}`);
      const next: Kept = {
        file: '',
        origin: verified.origin,
        treeSize: verified.treeSize,
        rootHash: verified.rootHash,
        signedAt: new Date(verified.signedAt * 1000).toISOString(),
      };
      next.file = fileName(next);
      if (next.signedAt > since) moved = true;
      since = next.signedAt;
      const existing = held.get(next.file);
      if (existing) {
        if (existing.origin !== next.origin || !existing.rootHash.equals(next.rootHash))
          throw stop(`disagrees with the checkpoint already kept in ${existing.file}`);
        continue;
      }
      if (last) {
        if (next.origin !== last.origin)
          throw stop(`is of another journal (${next.origin}) than the ones in the folder (${last.origin})`);
        if (next.treeSize < last.treeSize)
          throw stop(
            `counts fewer entries than the ${last.treeSize} of ${last.file}: entries that were under a signed checkpoint are gone`,
          );
        const proof =
          next.treeSize === last.treeSize
            ? []
            : (await context.client.journalConsistency(last.treeSize, next.treeSize)).proof.map((hash) =>
                Buffer.from(hash, 'base64'),
              );
        if (!verifyMerkleConsistency(last.treeSize, next.treeSize, last.rootHash, next.rootHash, proof))
          throw stop(`does not only add to ${last.file}: the journal was changed under a checkpoint that was kept`);
      }
      writeFileSync(join(folder, next.file), `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: 'wx' });
      held.set(next.file, next);
      saved.push(next);
      last = next;
    }
    // A page that moved no further in time would be asked for again for ever.
    if (!page.hasMore || !moved) break;
  }
  if (!last) {
    const status = await context.client.journalStatus();
    return { data: { saved: 0, newest: null, consistent: true }, lines: [`Saved no checkpoint. ${status.statement}`] };
  }
  const tokens = saved.length ? '' : ' (already in the folder)';
  return {
    data: {
      saved: saved.map((item) => item.file),
      newest: { treeSize: last.treeSize, signedAt: last.signedAt },
      consistent: true,
    },
    lines: [
      `Saved ${plural(saved.length, 'checkpoint')}; the newest counts ${last.treeSize} ${last.treeSize === 1 ? 'entry' : 'entries'}, signed at ${last.signedAt}${tokens}; consistent.`,
    ],
  };
}
