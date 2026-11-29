#!/usr/bin/env node
// Checks a Ledger database's journal against its signed checkpoints, offline, from what `psql` prints for the query
// below and from a folder of checkpoints kept outside the deployment:
//
//   psql "$DATABASE_ADMIN_URL" -At -c "$(node tools/verifier/journal-check.mjs --query)" \
//     | node tools/verifier/journal-check.mjs --kept FOLDER --checkpoint-key FOLDER/keys.txt
//
// For each organization it recomputes every stream's hash chain from the kept envelopes, checks that every leaf of
// the tree is the journal entry it names, rebuilds the tree from the leaves alone, and compares its head at each
// count with every checkpoint stored in the database and every checkpoint in the folder, after checking each one's
// signature. It prints one JSON line: what it checked, or the first disagreement, with exit code 1. It needs Node
// alone and imports nothing from Ledger but the offline verifier's own code.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { BundleVerificationError, canonicalize, entryHash, sha256 } from './integrity.mjs';
import {
  BACKDATING_TOLERANCE_SECONDS,
  checkpointImprint,
  journalLeafHash,
  journalNodeHash,
  parseCheckpoint,
  readPublicKeys,
  tryReadTimestamp,
  verifyCheckpointSignature,
} from './checkpoint.mjs';

const QUERY = `SELECT json_build_object('kind','event','tenant',tenant_id,'id',id,'stream',stream_id,'sequence',stream_sequence::text,
'previous',previous_hash,'entry',entry_hash,'digest',envelope_digest,'encoding',encoding_version,'envelope',immutable_envelope,
'received',received_at) FROM journal_events
UNION ALL SELECT json_build_object('kind','head','tenant',tenant_id,'stream',id,'name',name,'sequence',sequence::text,'entry',head_hash) FROM streams
UNION ALL SELECT json_build_object('kind','tree','tenant',tenant_id,'journal',journal_id) FROM journal_trees
UNION ALL SELECT json_build_object('kind','leaf','tenant',tenant_id,'index',leaf_index::text,'id',event_id,'stream',stream_id,
'sequence',stream_sequence::text,'entry',entry_hash) FROM journal_leaves
UNION ALL SELECT json_build_object('kind','checkpoint','tenant',tenant_id,'id',id,'note',note) FROM journal_checkpoints
UNION ALL SELECT json_build_object('kind','token','tenant',tenant_id,'checkpoint',checkpoint_id,'response',encode(response,'base64'))
FROM journal_checkpoint_attempts WHERE outcome='kept'
UNION ALL SELECT json_build_object('kind','problem','tenant',tenant_id,'key',key) FROM journal_tree_problems`;

class Disagreement extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.result = { status: 'failed', code, message, ...details };
  }
}

/** Folds the whole subtrees of a tree, left to right, into its head. */
function fold(stack) {
  let hash = stack.at(-1).hash;
  for (let index = stack.length - 2; index >= 0; index--) hash = journalNodeHash(stack[index].hash, hash);
  return hash;
}
/** The head of a tree of each wanted count, from its leaves in order: one pass, a stack of whole subtrees. */
function headsAt(leaves, counts) {
  const wanted = new Set(counts);
  const roots = new Map();
  const stack = [];
  leaves.forEach((leaf, index) => {
    let node = { level: 0, hash: journalLeafHash(leaf.entry) };
    while (stack.length && stack.at(-1).level === node.level)
      node = { level: node.level + 1, hash: journalNodeHash(stack.pop().hash, node.hash) };
    stack.push(node);
    if (wanted.has(index + 1)) roots.set(index + 1, fold(stack));
  });
  return roots;
}

function checkChains(tenant, organization) {
  const byStream = new Map();
  for (const event of organization.events) byStream.set(event.stream, [...(byStream.get(event.stream) ?? []), event]);
  for (const head of organization.heads) {
    const stream = (byStream.get(head.stream) ?? []).sort((a, b) => Number(BigInt(a.sequence) - BigInt(b.sequence)));
    const where = { organization: tenant, stream: head.name };
    let previous = '';
    stream.forEach((event, index) => {
      const at = { ...where, sequence: event.sequence };
      if (BigInt(event.sequence) !== BigInt(index + 1))
        throw new Disagreement('journal_chain', `Entry ${index + 1} of the stream is missing`, {
          firstDisagreement: { ...where, sequence: String(index + 1) },
        });
      if (
        event.encoding !== 'ledger.v6.sha256.jcs.1' ||
        event.envelope === null ||
        canonicalize(JSON.parse(event.envelope)) !== event.envelope ||
        sha256(event.envelope) !== event.digest ||
        event.previous !== previous ||
        entryHash(tenant, event.stream, BigInt(event.sequence), event.previous, event.digest) !== event.entry
      )
        throw new Disagreement(
          'journal_chain',
          'A journal entry does not recompute or does not follow the entry before it',
          { firstDisagreement: at },
        );
      previous = event.entry;
    });
    if (head.sequence !== String(stream.length) || head.entry !== previous)
      throw new Disagreement('journal_chain', 'A stream’s head does not match its last entry', {
        firstDisagreement: where,
      });
    byStream.delete(head.stream);
  }
  if (byStream.size)
    throw new Disagreement('journal_chain', 'Entries belong to a stream that has no head', {
      firstDisagreement: { organization: tenant },
    });
}

function checkLeaves(tenant, organization) {
  const events = new Map(organization.events.map((event) => [event.id, event]));
  const names = new Map(organization.heads.map((head) => [head.stream, head.name]));
  const leaves = [...organization.leaves].sort((a, b) => Number(BigInt(a.index) - BigInt(b.index)));
  const last = new Map();
  leaves.forEach((leaf, index) => {
    const at = {
      organization: tenant,
      stream: names.get(leaf.stream) ?? leaf.stream,
      sequence: leaf.sequence,
      leafIndex: index,
    };
    if (BigInt(leaf.index) !== BigInt(index))
      throw new Disagreement('journal_leaf', `Leaf ${index} of the tree is missing`, {
        firstDisagreement: { organization: tenant, leafIndex: index },
      });
    const event = events.get(leaf.id);
    if (!event || event.entry !== leaf.entry || event.stream !== leaf.stream || event.sequence !== leaf.sequence)
      throw new Disagreement(
        'journal_leaf',
        event
          ? 'The journal’s entry at this position is not the entry the tree counted: it was changed after it was counted'
          : 'The tree counted an entry the journal no longer holds',
        { firstDisagreement: at },
      );
    if (BigInt(leaf.sequence) !== BigInt(last.get(leaf.stream) ?? 0) + 1n)
      throw new Disagreement('journal_leaf', 'The tree counted a stream’s entries out of order or with a gap', {
        firstDisagreement: at,
      });
    last.set(leaf.stream, leaf.sequence);
    leaf.received = Date.parse(event.received);
    leaf.name = at.stream;
  });
  return { leaves, last, names };
}

const count = (number, noun, plural = `${noun}s`) => `${number} ${number === 1 ? noun : plural}`;

function checkOrganization(tenant, organization, keys, kept) {
  checkChains(tenant, organization);
  const { leaves, last, names } = checkLeaves(tenant, organization);
  const stored = organization.checkpoints.map((item) => ({ ...item, where: 'stored in the database' }));
  const held = kept.map((item) => ({ ...item, where: `kept in ${item.file}` }));
  const checkpoints = [...stored, ...held].map((item) => {
    let checkpoint;
    try {
      checkpoint = parseCheckpoint(item.note);
    } catch (error) {
      if (!(error instanceof BundleVerificationError)) throw error;
      throw new Disagreement('checkpoint_format', `A checkpoint ${item.where} is not a signed checkpoint`, {
        organization: tenant,
      });
    }
    let signed = null;
    if (keys.length)
      try {
        signed = verifyCheckpointSignature(checkpoint, keys);
      } catch (error) {
        if (!(error instanceof BundleVerificationError)) throw error;
        throw new Disagreement(
          error.issues[0].code,
          `A checkpoint ${item.where} of ${count(Number(checkpoint.treeSize), 'entry', 'entries')}: ${error.message}`,
          {
            organization: tenant,
          },
        );
      }
    const size = Number(checkpoint.treeSize);
    if (!Number.isSafeInteger(size) || size <= 0)
      throw new Disagreement('checkpoint_format', `A checkpoint ${item.where} must count at least one entry`, {
        organization: tenant,
      });
    if (
      item.where === 'stored in the database' &&
      organization.journal &&
      checkpoint.origin.slice(checkpoint.origin.lastIndexOf('/') + 1) !== organization.journal
    )
      throw new Disagreement(
        'checkpoint_origin',
        `A checkpoint ${item.where} names another journal (${checkpoint.origin}) than this database’s (${organization.journal})`,
        { organization: tenant },
      );
    return { ...item, checkpoint, size, signedAt: signed?.signedAt ?? null };
  });
  checkpoints.sort((a, b) => a.size - b.size || (a.signedAt ?? 0) - (b.signedAt ?? 0));
  const heads = headsAt(
    leaves,
    checkpoints.map((item) => item.size),
  );
  // A checkpoint kept outside that still matches bounds a change from below whoever made it. A stored one that still
  // matches does so only if whoever changed the journal could not sign: with the key, stored checkpoints can be made
  // to match anything.
  const matching = { kept: 0, stored: [] };
  for (const item of checkpoints) {
    const signedAt = item.signedAt === null ? null : new Date(item.signedAt * 1000).toISOString();
    const isKept = item.where !== 'stored in the database';
    if (item.size > leaves.length)
      throw new Disagreement(
        'journal_shorter',
        `The journal’s tree holds ${count(leaves.length, 'entry', 'entries')}, fewer than the ${item.size} a checkpoint ${item.where} counts: entries that were under a signed checkpoint are gone`,
        {
          organization: tenant,
          checkpoint: { treeSize: item.size, signedAt },
          firstDisagreement: { organization: tenant, afterEntries: leaves.length, upToEntries: item.size },
        },
      );
    if (!heads.get(item.size).equals(item.checkpoint.rootHash)) {
      const after = Math.min(matching.kept, item.size);
      const storedBelow = Math.max(0, ...matching.stored.filter((size) => size < item.size));
      throw new Disagreement(
        'journal_head',
        `The journal’s first ${count(item.size, 'entry', 'entries')} no longer give the head of a checkpoint ${item.where}. A head cannot say which entry changed: it is among the entries after the last kept checkpoint that still matches`,
        {
          organization: tenant,
          checkpoint: { treeSize: item.size, signedAt },
          firstDisagreement: {
            organization: tenant,
            afterEntries: after,
            upToEntries: item.size,
            leafIndexes: `${after} to ${item.size - 1}`,
            ...(storedBelow > after
              ? {
                  storedCheckpointsSay: {
                    afterEntries: storedBelow,
                    unless:
                      'whoever changed the journal could also sign checkpoints: a stored checkpoint can then be made to match',
                  },
                }
              : {}),
          },
        },
      );
    }
    if (isKept) matching.kept = Math.max(matching.kept, item.size);
    else matching.stored.push(item.size);
  }
  // An entry that states it was received well before a checkpoint that does not cover it was added later than it says.
  const timed = checkpoints.filter((item) => item.signedAt !== null);
  let latest = null;
  let next = 0;
  leaves.forEach((leaf, index) => {
    for (; next < timed.length && timed[next].size <= index; next++)
      if (!latest || timed[next].signedAt > latest.signedAt) latest = timed[next];
    if (latest && leaf.received < (latest.signedAt - BACKDATING_TOLERANCE_SECONDS) * 1000)
      throw new Disagreement(
        'journal_backdated',
        `An entry states it was received at ${new Date(leaf.received).toISOString()}, but a checkpoint ${latest.where}, signed at ${new Date(latest.signedAt * 1000).toISOString()}, counts ${latest.size} entries and does not reach it: it was added to the journal after the time it states`,
        { firstDisagreement: { organization: tenant, stream: leaf.name, sequence: leaf.sequence, leafIndex: index } },
      );
  });
  // Every entry received well before the newest stored checkpoint was signed should be in the tree by then.
  const refused = new Set(organization.problems.filter((key) => key.startsWith('stream:')).map((key) => key.slice(7)));
  const newest = stored.length
    ? Math.max(
        ...checkpoints.filter((item) => item.where === 'stored in the database').map((item) => item.signedAt ?? 0),
      )
    : 0;
  if (newest)
    for (const event of organization.events)
      if (
        BigInt(event.sequence) > BigInt(last.get(event.stream) ?? 0) &&
        !refused.has(event.stream) &&
        Date.parse(event.received) < (newest - BACKDATING_TOLERANCE_SECONDS) * 1000
      )
        throw new Disagreement(
          'journal_uncounted',
          'A journal entry older than the newest checkpoint was never counted into the tree',
          {
            firstDisagreement: {
              organization: tenant,
              stream: names.get(event.stream) ?? event.stream,
              sequence: event.sequence,
            },
          },
        );
  let tokens = 0;
  let tokensNotRead = 0;
  const notes = new Map(stored.map((item) => [item.id, item.note]));
  for (const token of organization.tokens) {
    const note = notes.get(token.checkpoint);
    const read = tryReadTimestamp(Buffer.from(token.response.replace(/\s+/g, ''), 'base64'));
    if (!read.reading) tokensNotRead += 1;
    else if (!note || !read.reading.imprint.equals(checkpointImprint(note)))
      throw new Disagreement(
        'timestamp_imprint',
        'A time-stamp token kept for a checkpoint is about another digest than that checkpoint’s',
        { organization: tenant },
      );
    else tokens += 1;
  }
  return {
    entries: organization.events.length,
    leaves: leaves.length,
    stored: stored.length,
    kept: held.length,
    tokens,
    tokensNotRead,
    refusedStreams: refused.size,
  };
}

async function keptCheckpoints(folder) {
  const kept = [];
  for (const name of (await readdir(folder)).sort()) {
    if (!/\.(txt|json)$/.test(name)) continue;
    const text = await readFile(join(folder, name), 'utf8');
    let note = text;
    if (name.endsWith('.json'))
      try {
        note = JSON.parse(text).note;
      } catch {
        note = undefined;
      }
    try {
      kept.push({ file: name, note, origin: parseCheckpoint(note).origin });
    } catch {
      // The folder also holds the public key file and other notes of the operator's own; only checkpoints are read.
      // A file named as the client saves a checkpoint is one that was kept: damaged, it is named, not passed over.
      if (/^checkpoint-\d/.test(name))
        throw new Disagreement('checkpoint_format', `The kept file ${name} is not a signed checkpoint`);
    }
  }
  return kept;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--query')) {
    console.log(QUERY.replace(/\n/g, ' '));
    return;
  }
  if (args.includes('--help')) {
    console.log(
      'Usage: psql "$DATABASE_ADMIN_URL" -At -c "$(node tools/verifier/journal-check.mjs --query)" | node tools/verifier/journal-check.mjs [--kept FOLDER] [--checkpoint-key KEY_OR_FILE]...',
    );
    return;
  }
  let folder;
  const keys = [];
  for (let index = 0; index < args.length; index++) {
    const value = args[index + 1];
    if (args[index] === '--kept' && value && !folder) folder = args[++index];
    else if (args[index] === '--checkpoint-key' && value) {
      index++;
      let found = readPublicKeys(value);
      if (!found.length) found = readPublicKeys(await readFile(value, 'utf8'));
      if (!found.length) throw new Disagreement('cli_arguments', `${value} holds no Ed25519 public key`);
      keys.push(...found);
    } else throw new Disagreement('cli_arguments', 'Unknown or incomplete argument: see --help');
  }
  const organizations = new Map();
  const of = (tenant) => {
    if (!organizations.has(tenant))
      organizations.set(tenant, {
        events: [],
        heads: [],
        leaves: [],
        checkpoints: [],
        tokens: [],
        problems: [],
        journal: null,
      });
    return organizations.get(tenant);
  };
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    const organization = of(item.tenant);
    if (item.kind === 'event') organization.events.push(item);
    else if (item.kind === 'head') organization.heads.push(item);
    else if (item.kind === 'leaf') organization.leaves.push(item);
    else if (item.kind === 'checkpoint') organization.checkpoints.push(item);
    else if (item.kind === 'token') organization.tokens.push(item);
    else if (item.kind === 'problem') organization.problems.push(item.key);
    else if (item.kind === 'tree') organization.journal = item.journal;
  }
  if (!organizations.size)
    throw new Disagreement('journal_empty', 'Nothing was read: is the query right, and is this the owner connection?');
  const kept = folder ? await keptCheckpoints(folder) : [];
  const journals = new Map(
    [...organizations].filter(([, value]) => value.journal).map(([tenant, value]) => [value.journal, tenant]),
  );
  const keptBy = new Map();
  const keptElsewhere = [];
  for (const item of kept) {
    const tenant = journals.get(item.origin.slice(item.origin.lastIndexOf('/') + 1));
    if (tenant) keptBy.set(tenant, [...(keptBy.get(tenant) ?? []), item]);
    else keptElsewhere.push(item);
  }
  if (keptElsewhere.length)
    throw new Disagreement(
      'checkpoint_journal_mismatch',
      `${count(keptElsewhere.length, 'kept checkpoint')} (${keptElsewhere.map((item) => item.file).join(', ')}) names a journal this database does not hold: the journal tree may have been replaced`,
      { origins: [...new Set(keptElsewhere.map((item) => item.origin))] },
    );
  const totals = {
    organizations: 0,
    entries: 0,
    leaves: 0,
    stored: 0,
    kept: 0,
    tokens: 0,
    tokensNotRead: 0,
    refusedStreams: 0,
  };
  for (const tenant of [...organizations.keys()].sort()) {
    const result = checkOrganization(tenant, organizations.get(tenant), keys, keptBy.get(tenant) ?? []);
    totals.organizations += 1;
    for (const [name, value] of Object.entries(result)) totals[name] += value;
  }
  const notChecked = [];
  if (!keys.length)
    notChecked.push(
      'No public key was given (--checkpoint-key): the checkpoints’ signatures and signed times were not checked, so no entry was compared with a checkpoint’s time.',
    );
  if (!totals.kept)
    notChecked.push(
      'No checkpoint kept outside the deployment was given (--kept): a journal rewritten together with its stored tree and checkpoints agrees with itself.',
    );
  if (totals.tokensNotRead)
    notChecked.push(`${count(totals.tokensNotRead, 'time-stamp token')} this verifier could not read.`);
  if (totals.tokens)
    notChecked.push(
      'The time-stamp authority’s own signature and certificate on each token: check them with openssl ts -verify.',
    );
  if (totals.refusedStreams)
    notChecked.push(
      `${count(totals.refusedStreams, 'stream')} whose entries the tree refused: see journal_tree_problems.`,
    );
  const { stored, kept: keptChecked, ...counts } = totals;
  console.log(
    JSON.stringify({ status: 'verified', ...counts, checkpoints: { stored, kept: keptChecked }, notChecked }),
  );
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Disagreement)) throw error;
  console.log(JSON.stringify(error.result));
  process.exitCode = 1;
}
