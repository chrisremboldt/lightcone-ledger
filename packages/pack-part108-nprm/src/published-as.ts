import type { RulePackPublishedAs, RulePackVersion } from '@ledger/contracts';
import { PART108_NPRM_SOURCE_ID } from './retained-document.js';
import { sectionQuoted } from './sections.js';

/** The rulemaking the retained notice belongs to, as the Federal Register identifies it. */
export const PART108_RULEMAKING = Object.freeze({
  kind: 'rulemaking' as const,
  regulationIdNumbers: ['2120-AL82'],
  docketId: 'FAA-2025-1908',
  quotedDocument: { number: '2025-14992', publishedOn: '2025-08-07' },
  proposes: { title: 14, part: '108' },
});

/**
 * Where the text each version quotes is published: a notice of proposed rulemaking, named by its rulemaking. Stated
 * beside the pack, outside its digest. A version that declares no sections gets the section of each rule from the
 * rule's own reference, which this package writes.
 */
export function part108NprmPublishedAs(versions: readonly RulePackVersion[]): Record<number, RulePackPublishedAs[]> {
  return Object.fromEntries(
    versions.map((version) => [
      version.version,
      [
        {
          sourceId: PART108_NPRM_SOURCE_ID,
          publication: structuredClone(PART108_RULEMAKING),
          ...(version.sections
            ? {}
            : {
                sections: Object.fromEntries(
                  version.leaves.map((leaf) => [leaf.id, sectionQuoted(leaf.source.reference)]),
                ),
              }),
        },
      ],
    ]),
  );
}
