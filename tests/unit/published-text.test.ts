import { beforeAll, describe, expect, it } from 'vitest';
import type { RulePackPublishedAs, RulePackVersion } from '../../packages/contracts/src/index.js';
import { listObservationTypes, observationRegistryV1 } from '../../packages/contracts/src/index.js';
import {
  followSettings,
  getRulePackVersion,
  listRulePackVersions,
  observationTypeChoices,
  publishedAsProblem,
  publishedTextDrafts,
  publishedTextEntries,
  quotedSection,
  readSentence,
  renderNoticeEmail,
  noticeWebhookBody,
  rulePackPublishedAs,
  type AmendmentFact,
  type DocumentFact,
  type PublishedFacts,
  type ReadFact,
} from '../../packages/domain/src/index.js';
import { PART107_EDITION_DATE } from '../../packages/pack-part107/src/index.js';
import { PART108_RULEMAKING } from '../../packages/pack-part108-nprm/src/index.js';
import { packTemplate, registerStandardPacks } from '../../packages/standard-packs/src/index.js';

// What a publisher has listed since the text a pack quotes (docs/design/published-text-changes.md): what the two
// built-in packs say of where their text is published, each line a person reads, and each notice, from invented
// facts. Days in 2026 after the edition and in 2027 are invented; nothing of the kind was published.

const ZONE = 'America/Denver';
const NOW = '2026-11-28T14:00:00.000Z';
let part107: RulePackVersion;
let part108: RulePackVersion;
let as107: RulePackPublishedAs[];
let as108: RulePackPublishedAs[];

beforeAll(() => {
  registerStandardPacks();
  part107 = getRulePackVersion('ledger.part107', 2)!;
  part108 = getRulePackVersion('ledger.part108-nprm', 3)!;
  as107 = rulePackPublishedAs('ledger.part107', 2);
  as108 = rulePackPublishedAs('ledger.part108-nprm', 3);
});

const amendment = (
  part: string,
  identifier: string,
  effectiveOn: string,
  more: Partial<AmendmentFact['values']> = {},
  receivedAt = '2026-11-28T12:00:00.000Z',
): AmendmentFact => ({
  receivedAt,
  values: {
    codeTitle: '14',
    part,
    unit: 'section',
    identifier,
    heading: `§ ${identifier} A heading.`,
    effectiveOn,
    issuedOn: effectiveOn,
    removed: false,
    readAt: `https://www.ecfr.gov/on/${effectiveOn}/title-14/section-${identifier}`,
    ...more,
  },
});
const read = (
  reads: ReadFact['values']['interface'],
  at: string,
  outcome: 'answered' | 'failed' = 'answered',
  following: Partial<ReadFact['values']['following']> = {},
): ReadFact => ({
  at,
  receivedAt: at,
  values: {
    interface: reads,
    following: {
      parts:
        reads === 'code_versions'
          ? [
              { codeTitle: '14', part: '107', after: '2026-01-01' },
              { codeTitle: '14', part: '108', after: '2025-08-07' },
            ]
          : [{ codeTitle: '14', part: '108', after: '2025-08-07' }],
      regulationIdNumbers: reads === 'register_documents' ? ['2120-AL82'] : [],
      docketIds: reads === 'register_documents' ? ['FAA-2025-1908'] : [],
      ...following,
    },
    outcome,
    ...(outcome === 'failed' ? { reason: 'the service answered 503' } : {}),
  },
});
const document = (
  documentNumber: string,
  sourceType: string,
  action: string | undefined,
  publishedOn: string,
  more: Partial<DocumentFact['values']> = {},
  receivedAt = '2026-11-28T12:00:00.000Z',
): DocumentFact => ({
  receivedAt,
  values: {
    documentNumber,
    documentType: sourceType === 'Rule' ? 'rule' : sourceType === 'Proposed Rule' ? 'proposed_rule' : 'other',
    sourceType,
    ...(action ? { action } : {}),
    title: 'Invented for a test',
    publishedOn,
    regulationIdNumbers: ['2120-AL82'],
    docketIds: ['Docket No. FAA-2025-1908'],
    parts: [
      { codeTitle: '14', part: '107' },
      { codeTitle: '14', part: '108' },
    ],
    readAt: `https://www.federalregister.gov/documents/${publishedOn.replaceAll('-', '/')}/${documentNumber}/invented`,
    follows: ['RIN:2120-AL82', 'DOCKET:FAA-2025-1908'],
    ...more,
  },
});
const facts = (given: Partial<PublishedFacts>): PublishedFacts => ({
  amendments: [],
  documents: [],
  reads: [],
  firstRegisterRead: {},
  ...given,
});
const codeRead = read('code_versions', '2026-11-28T13:02:00.000Z');
const registerRead = read('register_documents', '2026-11-28T13:04:00.000Z');
const lines107 = (given: Partial<PublishedFacts>, now = NOW) =>
  publishedTextEntries(part107, as107, facts(given), now, ZONE)[0]!;
const lines108 = (given: Partial<PublishedFacts>, now = NOW) =>
  publishedTextEntries(part108, as108, facts(given), now, ZONE)[0]!;
const beside = (entry: ReturnType<typeof lines107>, section: string) =>
  [...entry.changes.values()]
    .flat()
    .filter(({ change }) => change.section === section)
    .map(({ change }) => change.sentence);

describe('where the built-in packs say their text is published', () => {
  it('states the edition of Part 107 every version quotes, and the section of each rule', () => {
    for (const version of [1, 2]) {
      const pack = getRulePackVersion('ledger.part107', version)!;
      const [entry, ...others] = rulePackPublishedAs('ledger.part107', version);
      expect(others).toEqual([]);
      expect(entry).toMatchObject({
        sourceId: 'govinfo.cfr.2026.title14.vol2.part107',
        publication: { kind: 'code', title: 14, part: '107', editionDate: PART107_EDITION_DATE },
      });
      expect(publishedAsProblem(pack, [entry!])).toBeUndefined();
      // The section is the rule's own where the pack declares sections, and the number its reference cites otherwise.
      for (const leaf of pack.leaves) {
        const section = quotedSection(leaf, entry!)!;
        expect(leaf.source.reference, leaf.id).toContain(`14 CFR ${section}`);
        expect(leaf.source.reference).toContain(`(edition of ${PART107_EDITION_DATE})`);
      }
      expect(Boolean(entry!.sections)).toBe(!pack.sections);
    }
  });

  it('names the rulemaking every version of the Part 108 pack quotes, by its identifier number, docket and document', () => {
    for (const version of [1, 2, 3]) {
      const pack = getRulePackVersion('ledger.part108-nprm', version)!;
      const [entry] = rulePackPublishedAs('ledger.part108-nprm', version);
      expect(entry).toMatchObject({ sourceId: 'govinfo.fr.2025-14992', publication: PART108_RULEMAKING });
      expect(PART108_RULEMAKING).toMatchObject({
        regulationIdNumbers: ['2120-AL82'],
        docketId: 'FAA-2025-1908',
        quotedDocument: { number: '2025-14992', publishedOn: '2025-08-07' },
        proposes: { title: 14, part: '108' },
      });
      for (const leaf of pack.leaves) {
        expect(leaf.source.kind).toBe('proposed_regulation');
        expect(leaf.source.reference, leaf.id).toContain(`Proposed 14 CFR ${quotedSection(leaf, entry!)}`);
      }
    }
  });

  it('moves no pinned digest, and follows no pack that does not say where its text is published', () => {
    expect(part107.digest).toBe('701c04fe1e9c8ad0e330b9826fe864391d0583cb706387f248d24c40e4b0a1c8');
    expect(part108.digest).toBe('e95017f405bd0a007cc636a3dd487685f59da94b4146d24c6af3b7b2e93f4dab');
    const followed = listRulePackVersions()
      .filter((pack) => rulePackPublishedAs(pack.packId, pack.version).length)
      .map((pack) => pack.packId);
    expect([...new Set(followed)]).toEqual(['ledger.part107', 'ledger.part108-nprm']);
  });

  it('refuses a statement that does not fit the pack', () => {
    const [entry] = as107;
    const code = (publication: object) =>
      [{ ...entry!, publication: { ...entry!.publication, ...publication } }] as never;
    expect(publishedAsProblem(part107, [{ ...entry!, sourceId: 'govinfo.cfr.other' }])).toBe(
      'no rule quotes source govinfo.cfr.other',
    );
    expect(publishedAsProblem(part107, [entry!, entry!])).toContain('is listed twice');
    expect(publishedAsProblem(part107, code({ part: '91' }))).toContain('which is not in part 91');
    expect(publishedAsProblem(part107, code({ editionDate: '2026-02-30' }))).toContain('is not a calendar date');
    expect(publishedAsProblem(part107, [{ ...entry!, sections: {} }])).toContain('the pack declares sections');
    const sectionless = getRulePackVersion('ledger.part107', 1)!;
    expect(publishedAsProblem(sectionless, [{ sourceId: entry!.sourceId, publication: entry!.publication }])).toContain(
      'has no section',
    );
  });
});

describe('a pack that quotes the Code', () => {
  it('says when the publisher was last read and that it lists no change, in the organization’s time zone', () => {
    const entry = lines107({ reads: [codeRead] });
    expect(entry.coverage.lines).toEqual([
      'Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher was last read on 28 November 2026, 06:02 MST and lists no change after that edition to a section this pack quotes.',
    ]);
    expect(entry.coverage).toMatchObject({
      changedSections: 0,
      documents: [],
      follow: { code: '14CFR107@2026-01-01' },
    });
    expect(entry.changes.size).toBe(0);
  });

  it('says nothing beside any rule for a change to a section no rule quotes', () => {
    const entry = lines107({ reads: [codeRead], amendments: [amendment('107', '107.3', '2026-03-16')] });
    expect(entry.changes.size).toBe(0);
    expect(entry.coverage.lines[0]).toContain('lists no change after that edition to a section this pack quotes');
  });

  it('puts the line beside each rule that quotes an amended section, with the publisher’s address for that day', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [
        amendment('107', '107.51', '2026-03-16', {
          heading: '§ 107.51   Operating limitations for small unmanned aircraft.',
        }),
      ],
    });
    const rules = part107.leaves.filter((leaf) => leaf.section === '107.51');
    expect(rules.length).toBeGreaterThan(1);
    expect([...entry.changes.keys()].sort()).toEqual(rules.map((leaf) => leaf.id).sort());
    expect(entry.changes.get(rules[0]!.id)!.map(({ change }) => change)).toEqual([
      {
        section: '107.51',
        effectiveOn: '2026-03-16',
        issuedOn: '2026-03-16',
        removed: false,
        sentence: 'The published text of § 107.51 was amended on 16 March 2026, after the edition this pack quotes.',
        readAt: 'https://www.ecfr.gov/on/2026-03-16/title-14/section-107.51',
      },
    ]);
    expect(entry.coverage.lines[0]).toContain(
      'lists changes after that edition to 1 section this pack quotes, marked below.',
    );
    expect(entry.coverage.changedSections).toBe(1);
  });

  it('says a section was removed, and that the interface does not say where its words went', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [amendment('107', '107.36', '2026-03-16', { removed: true })],
    });
    expect(beside(entry, '107.36')[0]).toBe(
      '§ 107.36 was removed from the published text on 16 March 2026, after the edition this pack quotes. The publisher’s interface does not say whether its words moved to another section.',
    );
  });

  it('quotes the publisher’s heading when a section is emptied without being marked removed', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [amendment('107', '107.9', '2026-03-16', { heading: '§ 107.9   [Reserved]' })],
    });
    expect(beside(entry, '107.9')[0]).toBe(
      'The published text of § 107.9 was amended on 16 March 2026, after the edition this pack quotes. The publisher now heads it “§ 107.9 [Reserved]”.',
    );
  });

  it('says so when a change dated before the edition was issued after it', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [
        amendment('107', '107.51', '2025-12-15', {
          issuedOn: '2026-02-09',
          heading: '§ 107.51 Operating limitations for small unmanned aircraft.',
        }),
      ],
    });
    expect(beside(entry, '107.51')[0]).toBe(
      'A change to the published text of § 107.51, dated 15 December 2025, was issued on 9 February 2026, after the edition this pack quotes.',
    );
  });

  it('shows one line for a section and date the publisher listed twice, and ignores what is not after the edition', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [
        amendment('107', '107.51', '2026-03-16', { heading: 'first' }, '2026-11-27T12:00:00.000Z'),
        amendment('107', '107.51', '2026-03-16', { heading: 'corrected' }, '2026-11-28T12:00:00.000Z'),
        amendment('107', '107.51', '2025-11-03'),
        amendment('107', '107.51', '2026-06-01'),
      ],
    });
    const rule = part107.leaves.find((leaf) => leaf.section === '107.51')!;
    expect(entry.changes.get(rule.id)!.map(({ change }) => change.effectiveOn)).toEqual(['2026-06-01', '2026-03-16']);
    expect(entry.changes.get(rule.id)![1]!.change.sentence).toContain('“corrected”');
  });

  it('never implies no change without a read: none on file, a failed read, an old read, a read for a later day', () => {
    expect(lines107({}).coverage.lines).toEqual([
      'Published text: 14 CFR Part 107, edition of 1 January 2026. No read of the publisher is on file, so nothing here says whether that text has changed since.',
    ]);
    const failed = read('code_versions', '2026-11-28T13:02:00.000Z', 'failed');
    expect(lines107({ reads: [failed] }).coverage.lines[0]).toBe(
      'Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher has been asked and has not answered: the last read, on 28 November 2026, 06:02 MST, failed (the service answered 503). Nothing here says whether that text has changed since.',
    );
    const earlier = read('code_versions', '2026-11-27T13:02:00.000Z');
    expect(lines107({ reads: [failed, earlier] }).coverage.lines[0]).toBe(
      'Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher did not answer: the last read, on 28 November 2026, 06:02 MST, failed (the service answered 503). It last answered on 27 November 2026, 06:02 MST and then listed no change after that edition to a section this pack quotes.',
    );
    expect(lines107({ reads: [codeRead] }, '2026-12-02T14:00:00.000Z').coverage.lines[0]).toBe(
      'Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher has not been read since 28 November 2026, 06:02 MST. It then listed no change after that edition to a section this pack quotes.',
    );
    const later = read('code_versions', '2026-11-28T13:02:00.000Z', 'answered', {
      parts: [{ codeTitle: '14', part: '107', after: '2026-06-01' }],
    });
    expect(lines107({ reads: [later] }).coverage.lines[0]).toBe(
      'Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher is read for changes after 1 June 2026, later than the edition this pack quotes; changes before that day are not on file.',
    );
    // A read of the Federal Register says nothing of the Code.
    expect(lines107({ reads: [registerRead] }).coverage.lines[0]).toContain('No read of the publisher is on file');
  });

  it('never calls the pack wrong, out of date or superseded', () => {
    const entry = lines107({
      reads: [codeRead],
      amendments: [
        amendment('107', '107.51', '2026-03-16'),
        amendment('107', '107.36', '2026-03-16', { removed: true }),
      ],
    });
    const said = [
      ...entry.coverage.lines,
      ...[...entry.changes.values()].flat().map(({ change }) => change.sentence),
    ].join(' ');
    expect(said).not.toMatch(
      /out of date|outdated|superseded|wrong|no longer applies|still applies|compliant|invalid/i,
    );
  });
});

describe('a pack that quotes a proposed rule', () => {
  const reopening = document(
    '2027-90001',
    'Proposed Rule',
    'Notice of proposed rulemaking; reopening of comment period.',
    '2027-01-20',
  );
  const correction = document(
    '2027-90002',
    'Proposed Rule',
    'Notice of proposed rulemaking (NPRM); correction.',
    '2027-02-03',
    {
      correctionOf: '2025-14992',
    },
  );
  const rule = document('2027-90003', 'Rule', 'Final rule.', '2027-05-14', { effectiveOn: '2027-07-13' });
  const notification = document('2027-90004', 'Rule', 'Notification of availability.', '2027-06-01', {
    regulationIdNumbers: [],
    docketIds: ['Docket No. FAA-2027-0000'],
    parts: [{ codeTitle: '14', part: '108' }],
    follows: ['14CFR108'],
  });
  const quoted = document('2025-14992', 'Proposed Rule', 'Notice of proposed rulemaking (NPRM)', '2025-08-07');
  const later = '2027-08-01T14:00:00.000Z';
  const reads = [
    read('code_versions', '2027-08-01T13:02:00.000Z'),
    read('register_documents', '2027-08-01T13:04:00.000Z'),
  ];

  it('names the rulemaking and says when each publisher was last read', () => {
    const entry = lines108({ reads: [codeRead, registerRead], documents: [quoted] });
    expect(entry.coverage.lines).toEqual([
      'Published text: a proposed rule, Federal Register document 2025-14992 of 7 August 2025 (RIN 2120-AL82, docket FAA-2025-1908). The Federal Register was last read on 28 November 2026, 06:04 MST and lists no later document in this rulemaking.',
      'The Code of Federal Regulations was last read on 28 November 2026, 06:02 MST and lists no section of 14 CFR Part 108 that this pack quotes from the proposal.',
    ]);
    expect(entry.coverage.documents).toEqual([]);
    expect(entry.coverage.follow).toEqual({
      register: 'RIN:2120-AL82;DOCKET:FAA-2025-1908;14CFR108@2025-08-07',
      code: '14CFR108@2025-08-07',
    });
    expect(followSettings([lines107({}), entry])).toEqual({
      code: '14CFR107@2026-01-01;14CFR108@2025-08-07',
      register: 'RIN:2120-AL82;DOCKET:FAA-2025-1908;14CFR108@2025-08-07',
    });
  });

  it('says each publisher apart when only one has been read', () => {
    const entry = lines108({ reads: [registerRead] });
    expect(entry.coverage.lines[1]).toBe(
      'No read of the Code of Federal Regulations is on file, so nothing here says whether it holds 14 CFR Part 108.',
    );
    expect(lines108({ reads: [codeRead] }).coverage.lines[0]).toContain(
      'No read of the Federal Register is on file, so nothing here says whether a later document has been published in this rulemaking.',
    );
  });

  it('lists a reopening and a correction by the publisher’s own type and action line, and raises neither as a Rule', () => {
    const entry = lines108({ reads, documents: [quoted, reopening, correction] }, later);
    expect(entry.coverage.documents).toEqual([
      {
        documentNumber: '2027-90002',
        documentType: 'proposed_rule',
        publishedOn: '2027-02-03',
        line: '3 February 2027 · Proposed Rule · “Notice of proposed rulemaking (NPRM); correction.”',
        readAt: correction.values.readAt,
      },
      {
        documentNumber: '2027-90001',
        documentType: 'proposed_rule',
        publishedOn: '2027-01-20',
        line: '20 January 2027 · Proposed Rule · “Notice of proposed rulemaking; reopening of comment period.”',
        readAt: reopening.values.readAt,
      },
    ]);
    expect(entry.coverage.lines[0]).toContain('lists 2 later documents for this rulemaking, below.');
  });

  it('says a document of the type Rule was published, quoting its action line, in none of its own words a final rule', () => {
    const entry = lines108({ reads, documents: [quoted, reopening, rule, notification] }, later);
    const [availability, published] = entry.coverage.documents;
    expect(published).toMatchObject({
      documentNumber: '2027-90003',
      documentType: 'rule',
      line: '14 May 2027 · Rule · “Final rule.”',
      notice:
        'On 14 May 2027 the Federal Register published a document of type Rule in this rulemaking. Its action line reads “Final rule.” It states an effective date of 13 July 2027. This pack quotes the proposal of 7 August 2025.',
    });
    // A notification is of the type Rule too; it is said to cite the part, not to be of the rulemaking.
    expect(availability!.notice).toBe(
      'On 1 June 2027 the Federal Register published a document of type Rule that cites 14 CFR Part 108, the part this rulemaking proposes. Its action line reads “Notification of availability.” This pack quotes the proposal of 7 August 2025.',
    );
    expect(entry.coverage.documents.find((item) => item.documentNumber === '2027-90001')!.notice).toBeUndefined();
    const own = entry.coverage.documents.map((item) => (item.notice ?? '').replace(/“[^”]*”/g, '')).join(' ');
    expect(own).not.toMatch(/final rule/i);
    expect(
      lines108({ reads, documents: [document('2027-90009', 'Rule', undefined, '2027-05-20')] }, later).coverage
        .documents[0]!.notice,
    ).toContain('It gives no action line.');
  });

  it('says beside each rule that its section is now in the Code, and that the pack quotes the proposal', () => {
    const entry = lines108(
      {
        reads,
        amendments: [amendment('108', '108.40', '2027-07-13'), amendment('108', '108.999', '2027-07-13')],
      },
      later,
    );
    expect(beside(entry, '108.40')[0]).toBe(
      '§ 108.40 is now published in the Code of Federal Regulations, with text dated 13 July 2027. This pack quotes the proposal of 7 August 2025, not that text.',
    );
    expect(beside(entry, '108.999')).toEqual([]);
    expect(entry.coverage.lines[1]).toContain(
      'lists 1 section of 14 CFR Part 108 that this pack quotes from the proposal, marked below.',
    );
  });

  describe('its notices', () => {
    const first = { 'RIN:2120-AL82': '2026-11-28T13:04:00.000Z' };
    const drafts = (given: Partial<PublishedFacts>) =>
      publishedTextDrafts(part108, as108, facts({ reads, firstRegisterRead: first, ...given }), later, ZONE);

    it('tells of a reopening as a document of the type Proposed Rule, never as a rule', () => {
      const [draft, ...others] = drafts({ documents: [quoted, reopening] });
      expect(others).toEqual([]);
      expect(draft).toMatchObject({
        key: 'published-text.document:2027-90001',
        event: 'published-text.document',
        record: { label: 'Rule pack', id: 'ledger.part108-nprm', path: '/rules/coverage/ledger.part108-nprm' },
        publishedText: {
          subject:
            'A document of type Proposed Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
          sentence:
            'The Federal Register published a document of type Proposed Rule on 20 January 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Notice of proposed rulemaking; reopening of comment period.”',
          addresses: [reopening.values.readAt],
          facts: { documentType: 'proposed_rule', sourceType: 'Proposed Rule' },
        },
      });
      expect(JSON.stringify(draft)).not.toMatch(/type Rule\b/);
    });

    it('tells of a correction with the document it corrects', () => {
      const [draft] = drafts({ documents: [correction] });
      expect(draft!.publishedText!.sentence).toBe(
        'The Federal Register published a document of type Proposed Rule on 3 February 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Notice of proposed rulemaking (NPRM); correction.” It is published as a correction of document 2025-14992.',
      );
    });

    it('tells of a document of the type Rule under the identifier number, by the rulemaking and the pack’s title', () => {
      const [draft] = drafts({ documents: [rule] });
      expect(draft).toMatchObject({
        key: 'published-text.document:2027-90003',
        publishedText: {
          subject:
            'A document of type Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
          sentence:
            'The Federal Register published a document of type Rule on 14 May 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Final rule.”',
          addresses: [rule.values.readAt],
          facts: {
            documentNumber: '2027-90003',
            documentType: 'rule',
            action: 'Final rule.',
            effectiveOn: '2027-07-13',
          },
        },
      });
      const email = renderNoticeEmail(
        {
          version: 'notice.1',
          kind: 'published_text',
          event: draft!.event,
          organization: { id: 'tenant', name: 'Example Ridge Survey', timeZone: ZONE },
          assigneeId: 'person',
          record: draft!.record,
          publishedText: draft!.publishedText,
        },
        'https://ledger.example.org',
      );
      expect(email.subject).toBe(
        '[Example Ridge Survey] A document of type Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
      );
      expect(email.text).toContain(`Read it at the publisher: ${rule.values.readAt}`);
      expect(email.text).toContain('Ledger evaluated nothing again and opened no finding because of this.');
      expect(email.text).toContain('Open it in Ledger: https://ledger.example.org/rules/coverage/ledger.part108-nprm');
      expect(email.text.replace(/“[^”]*”/g, '')).not.toMatch(/final rule/i);
      const body = noticeWebhookBody(
        { id: 'n', createdAt: later },
        {
          version: 'notice.1',
          kind: 'published_text',
          event: draft!.event,
          organization: { id: 'tenant', name: 'Example Ridge Survey', timeZone: ZONE },
          assigneeId: 'person',
          record: draft!.record,
          publishedText: draft!.publishedText,
        },
        null,
      );
      expect(body).toMatchObject({
        kind: 'published_text',
        event: 'published-text.document',
        publishedText: {
          documentType: 'rule',
          sourceType: 'Rule',
          action: 'Final rule.',
          addresses: [rule.values.readAt],
        },
      });
    });

    it('tells of a Rule document published before the first read, and leaves other earlier documents to the screen', () => {
      const early = document(
        '2026-01644',
        'Proposed Rule',
        'Notice of proposed rulemaking; reopening of comment period.',
        '2026-01-28',
      );
      const earlyRule = document('2026-90000', 'Rule', 'Final rule.', '2026-03-01');
      expect(drafts({ documents: [early, earlyRule] }).map((draft) => draft.key)).toEqual([
        'published-text.document:2026-90000',
      ]);
      // With no answered read of the rulemaking at all, nothing is told yet.
      expect(
        publishedTextDrafts(part108, as108, facts({ documents: [rule], reads: [reads[0]!] }), later, ZONE),
      ).toEqual([]);
    });

    it('tells once that the proposed part is in the Code, naming the rulemaking and the pack', () => {
      const [draft, ...others] = drafts({
        amendments: [amendment('108', '108.40', '2027-07-13'), amendment('108', '108.45', '2027-07-13')],
      });
      expect(others).toEqual([]);
      expect(draft).toMatchObject({
        key: 'published-text.in-code:14:108:2027-07-13:2027-07-13',
        event: 'published-text.in-code',
        publishedText: {
          subject:
            '14 CFR Part 108 is now published in the Code of Federal Regulations (rulemaking RIN 2120-AL82, Part 108 NPRM checks (shadow only))',
          sentence:
            '14 CFR Part 108 is now published in the Code of Federal Regulations, with text dated 13 July 2027. “Part 108 NPRM checks (shadow only)” version 3 quotes the proposal of 7 August 2025.',
        },
      });
    });
  });
});

describe('notices of an amendment', () => {
  const drafts = (given: Partial<PublishedFacts>) => publishedTextDrafts(part107, as107, facts(given), NOW, ZONE);

  it('tells once of one amendment that changes and removes several quoted sections', () => {
    const amendments = [
      amendment('107', '107.65', '2026-03-16'),
      amendment('107', '107.51', '2026-03-16'),
      amendment('107', '107.36', '2026-03-16', { removed: true }),
      amendment('107', '107.3', '2026-03-16'),
    ];
    const [draft, ...others] = drafts({ reads: [codeRead], amendments });
    expect(others).toEqual([]);
    expect(draft).toMatchObject({
      key: 'published-text.amended:14:107:2026-03-16:2026-03-16',
      event: 'published-text.amended',
      publishedText: {
        subject: 'The published text of 14 CFR Part 107 changed on 16 March 2026',
        sentence:
          'The published text of 14 CFR § 107.51 and § 107.65 was amended on 16 March 2026, and § 107.36 was removed from it that day, after the edition “Part 107 checks (14 CFR as of 2026-01-01)” version 2 quotes (1 January 2026).',
        facts: { codeTitle: '14', part: '107', effectiveOn: '2026-03-16', editionDate: '2026-01-01' },
      },
    });
    expect(draft!.publishedText!.addresses).toHaveLength(3);
  });

  it('holds the notice until an answered read is on file after everything the amendment holds', () => {
    const amendments = [amendment('107', '107.51', '2026-03-16', {}, '2026-11-28T13:05:00.000Z')];
    // The only answered read was received before the amendment: the answer that held it may not all be on file yet.
    expect(drafts({ reads: [codeRead], amendments })).toEqual([]);
    expect(
      drafts({ reads: [read('code_versions', '2026-11-28T13:06:00.000Z', 'failed'), codeRead], amendments }),
    ).toEqual([]);
    expect(drafts({ reads: [read('code_versions', '2026-11-28T13:06:00.000Z'), codeRead], amendments })).toHaveLength(
      1,
    );
  });

  it('tells of nothing when no quoted section changed', () => {
    expect(drafts({ reads: [codeRead], amendments: [amendment('107', '107.3', '2026-03-16')] })).toEqual([]);
  });
});

describe('the words for a read', () => {
  it('names the read every statement of what a publisher lists rests on', () => {
    const words = { name: 'the publisher', lists: 'nothing new', unknown: 'anything changed' };
    for (const state of [
      { last: codeRead, lastAnswered: codeRead },
      { last: read('code_versions', NOW, 'failed'), lastAnswered: codeRead },
    ])
      expect(readSentence(state, words, NOW, 'UTC')).toMatch(/28 November 2026, \d\d:\d\d UTC/);
    expect(readSentence({}, words, NOW, 'UTC')).toBe(
      'No read of the publisher is on file, so nothing here says whether anything changed.',
    );
  });
});

describe('types that say what a publisher did', () => {
  const closed = ['published-text.amendment', 'published-text.document', 'published-text.read'];

  it('are closed to rules, and offered to nobody who picks a type for a rule or a control', () => {
    expect(
      listObservationTypes(observationRegistryV1)
        .filter((definition) => definition.readByRules === false)
        .map((definition) => definition.type),
    ).toEqual(closed);
    expect(observationTypeChoices().map((choice) => choice.type)).not.toEqual(expect.arrayContaining(closed));
    expect(packTemplate('procedure')['pack.yaml']).not.toContain('published-text.');
  });

  it('are read by no rule of any shipped pack', () => {
    for (const { packId, version } of listRulePackVersions())
      for (const leaf of getRulePackVersion(packId, version)!.leaves)
        if ('reads' in leaf) for (const item of leaf.reads) expect(closed, leaf.id).not.toContain(item.type);
  });
});
