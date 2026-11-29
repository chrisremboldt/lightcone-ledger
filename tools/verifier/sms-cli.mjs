#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { BundleVerificationError, parseStrictJson } from './integrity.mjs';
import { verifySmsExport } from './sms-export.mjs';
import { JOURNAL_USAGE, takeJournalOptions, writeTimestamps } from './journal-options.mjs';

const all = process.argv.slice(2);
if (all.includes('--help')) {
  console.log(
    `Usage: node tools/verifier/sms-cli.mjs EXPORT.json [--expected-manifest-sha256 DIGEST] ${JOURNAL_USAGE}`,
  );
  process.exit(0);
}
try {
  const { rest: args, journal, writeDirectory } = await takeJournalOptions(all);
  const flag = args.indexOf('--expected-manifest-sha256');
  const expectedManifestDigest = flag >= 0 ? args[flag + 1] : undefined;
  const file = args.find((arg, index) => !arg.startsWith('--') && (flag < 0 || index !== flag + 1));
  if (!file) throw new BundleVerificationError('cli_arguments', '$', 'An export file is required');
  if (flag >= 0 && (!expectedManifestDigest || expectedManifestDigest.startsWith('--')))
    throw new BundleVerificationError('cli_arguments', '$', 'The expected manifest digest needs a value');
  if ((await stat(file)).size > 64 * 1024 * 1024)
    throw new BundleVerificationError('file_bound', '$', 'Export file exceeds the 64 MiB verifier bound');
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
  } catch {
    throw new BundleVerificationError('utf8_encoding', '$', 'Export is not valid UTF-8 JSON');
  }
  // Three results, as the other exports' commands give: verified against the digest kept at export or the journal
  // proof under a public key; consistent with itself and no more; or failed.
  const result = verifySmsExport(parseStrictJson(source), { expectedManifestDigest, journal });
  if (writeDirectory) result.timestampFiles = await writeTimestamps(writeDirectory, journal.proof);
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'verified' ? 0 : 2;
} catch (error) {
  console.log(
    JSON.stringify({
      status: 'failed',
      issues:
        error instanceof BundleVerificationError
          ? error.issues
          : [{ code: 'file_operation', path: '$', message: 'The verifier could not read the export' }],
    }),
  );
  process.exitCode = 1;
}
