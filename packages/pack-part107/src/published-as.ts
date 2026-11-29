import type { RulePackPublishedAs, RulePackVersion } from '@ledger/contracts';
import { PART107_EDITION_DATE, PART107_SOURCE_ID } from './retained-document.js';
import { sectionQuoted } from './sections.js';

/**
 * Where the text each version quotes is published: the edition of 14 CFR Part 107 the retained document is. Stated
 * beside the pack, outside its digest. A version that declares no sections gets the section of each rule from the
 * rule's own reference, which this package writes.
 */
export function part107PublishedAs(versions: readonly RulePackVersion[]): Record<number, RulePackPublishedAs[]> {
  return Object.fromEntries(
    versions.map((version) => [
      version.version,
      [
        {
          sourceId: PART107_SOURCE_ID,
          publication: { kind: 'code' as const, title: 14, part: '107', editionDate: PART107_EDITION_DATE },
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
