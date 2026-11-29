import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildPackFile, packTemplate, readPackFile, verifiedPackFile } from '../src/index.js';

// The observation types that say what a publisher of regulation text did are closed to rules
// (docs/design/published-text-changes.md): an organization's own pack file that reads one is refused, so nothing a
// publisher did can become a result or a finding.

const closed = ['published-text.amendment', 'published-text.document', 'published-text.read'];

describe('a pack file that reads a type closed to rules', () => {
  it('is refused when it is built and when it is loaded', () => {
    const template = packTemplate('procedure');
    const description = parse(template['pack.yaml']!) as { rules: { id: string; reads?: { type: string }[] }[] };
    const built = buildPackFile(description, template['source.txt']!);
    for (const type of closed) {
      const rewritten = structuredClone(description);
      rewritten.rules.find((rule) => rule.reads)!.reads![0]!.type = type;
      expect(() => buildPackFile(rewritten, template['source.txt']!), type).toThrow(
        `reads ${type}, which records what a publisher did, not what the organization did, and is read by no rule`,
      );
      const file = structuredClone(built.file);
      const rule = file.rules.find((item) => 'reads' in item) as { reads: { type: string }[] };
      rule.reads[0]!.type = type;
      expect(() => verifiedPackFile(file), type).toThrow('is read by no rule');
      // As startup loads it from the folder LEDGER_PACKS_DIR names.
      const path = join(mkdtempSync(join(tmpdir(), 'ledger-closed-type-')), 'closed.pack.json');
      writeFileSync(path, JSON.stringify(file));
      expect(() => readPackFile(path), type).toThrow('is read by no rule');
    }
  });

  it('is refused when a rule’s population is designated by one', () => {
    const template = packTemplate('procedure');
    const description = parse(template['pack.yaml']!) as { rules: Record<string, unknown>[] };
    const rule = description.rules.find((item) => item.reads)!;
    rule.population = { of: 'designated', by: { type: 'published-text.amendment', versions: [1], field: 'subject' } };
    expect(() => buildPackFile(description, template['source.txt']!)).toThrow('is read by no rule');
  });
});
