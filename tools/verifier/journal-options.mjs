import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BundleVerificationError, parseStrictJson } from './integrity.mjs';
import { readPublicKeys, timestampFiles } from './checkpoint.mjs';

// The options every export's command takes for the journal proof issued beside the export, and the files they name.

export const JOURNAL_USAGE =
  '[--journal-proof PROOF.json] [--checkpoint-key KEY_OR_FILE]... [--kept-checkpoint FILE [--consistency FILE]]... [--write-timestamp DIRECTORY]';
const FLAGS = ['--journal-proof', '--checkpoint-key', '--kept-checkpoint', '--consistency', '--write-timestamp'];

const refuse = (message) => new BundleVerificationError('cli_arguments', '$', message);

async function text(file, maxBytes, what) {
  let size;
  try {
    size = (await stat(file)).size;
  } catch {
    throw refuse(`${what} ${file} could not be read`);
  }
  if (size > maxBytes) throw refuse(`${what} ${file} is larger than this verifier reads`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
  } catch {
    throw refuse(`${what} ${file} is not UTF-8 text`);
  }
}

/** A kept checkpoint: the signed note as text, or a file that holds it as "note". */
async function keptNote(file) {
  const source = await text(file, 1048576, 'The kept checkpoint');
  if (!source.trimStart().startsWith('{')) return source;
  const note = parseStrictJson(source, '$.keptCheckpoint')?.note;
  if (typeof note !== 'string') throw refuse(`The kept checkpoint ${file} holds no signed note`);
  return note;
}

/** A consistency proof: the hashes as a list, or the answer of GET /v1/journal/consistency that holds them as "proof". */
async function consistency(file) {
  const value = parseStrictJson(await text(file, 1048576, 'The consistency proof'), '$.consistency');
  const proof = Array.isArray(value) ? value : value?.proof;
  if (!Array.isArray(proof)) throw refuse(`The consistency proof ${file} holds no list of hashes`);
  return proof;
}

/**
 * Takes the journal options out of a command's arguments and reads the files they name. Returns the other arguments
 * untouched, what the verifier is given, and the folder to write time-stamp files into, if one was asked for.
 */
export async function takeJournalOptions(args) {
  const rest = [];
  const journal = { keys: [], kept: [] };
  let writeDirectory;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!FLAGS.includes(flag)) {
      rest.push(flag);
      continue;
    }
    const value = args[++index];
    if (value === undefined || value.startsWith('--')) throw refuse(`${flag} needs a value`);
    if (flag === '--journal-proof') {
      if (journal.proof) throw refuse('--journal-proof is given once');
      journal.proof = parseStrictJson(await text(value, 8388608, 'The journal proof'), '$');
    } else if (flag === '--checkpoint-key') {
      // The key itself, or a file that holds it: a PEM, or the deployment's keys page as text or JSON.
      let keys = readPublicKeys(value);
      if (!keys.length) keys = readPublicKeys(await text(value, 1048576, 'The public key file'));
      if (!keys.length) throw refuse(`${value} holds no Ed25519 public key`);
      for (const key of keys) if (!journal.keys.some((known) => known.equals(key))) journal.keys.push(key);
    } else if (flag === '--kept-checkpoint') journal.kept.push({ note: await keptNote(value) });
    else if (flag === '--consistency') {
      const last = journal.kept.at(-1);
      if (!last || last.consistency) throw refuse('--consistency follows the --kept-checkpoint it belongs to');
      last.consistency = await consistency(value);
    } else {
      if (writeDirectory) throw refuse('--write-timestamp is given once');
      writeDirectory = value;
    }
  }
  if (!journal.proof && (journal.kept.length || writeDirectory))
    throw refuse('--kept-checkpoint and --write-timestamp need --journal-proof');
  if (journal.kept.length && !journal.keys.length)
    throw refuse('--kept-checkpoint needs --checkpoint-key: a kept checkpoint is checked against the public key');
  return { rest, journal, writeDirectory };
}

/**
 * Writes the checkpoint and each time-stamp token of a proof into a folder, never over a file that is there, and
 * returns the files and the command that checks each token against the authority's root certificate.
 */
export async function writeTimestamps(directory, proof) {
  const { files, commands } = timestampFiles(proof);
  await mkdir(directory, { recursive: true });
  for (const file of files)
    try {
      await writeFile(join(directory, file.name), file.bytes, { flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      throw refuse(
        `${file.name} is already in ${directory} and nothing is written over a file: give --write-timestamp a folder without it`,
      );
    }
  return {
    directory,
    files: files.map((file) => file.name),
    commands,
    note: commands.length
      ? 'Run each command in that folder, with the root certificate the time-stamp authority publishes in place of AUTHORITY-ROOT.pem; add -untrusted FILE for intermediate certificates the token does not carry.'
      : 'The proof holds no time-stamp token: only the checkpoint was written.',
  };
}
