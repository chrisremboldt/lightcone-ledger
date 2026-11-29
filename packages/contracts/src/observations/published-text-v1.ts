import { Type, type Static, type TLiteral } from '@sinclair/typebox';
import { Closed, UtcTime, observationHeader, observationProvenance, subjectOf } from './envelope.js';
import type { ObservationTypeDefinition } from './registry.js';

// What a publisher of regulation text did (docs/design/published-text-changes.md): a version of a section it lists,
// a document it published, and one attempt to read it. They say nothing about what the organization did, so no rule
// reads them: each definition carries readByRules false.

const publishedSubjects = ['organization'] as const;
const CalendarDay = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'A calendar date as published.' });
const CodeTitle = Type.String({ pattern: '^[1-9]\\d?$', description: 'The title of the Code, such as 14.' });
const CodePart = Type.String({ pattern: '^[0-9][0-9A-Za-z]{0,9}$', description: 'The part, such as 107.' });
const Address = Type.String({ minLength: 10, maxLength: 1000, pattern: '^https://\\S+$' });
const Words = (maxLength: number, description: string) => Type.String({ minLength: 1, maxLength, description });
const oneOf = <const Values extends readonly string[]>(values: Values, description: string) =>
  Type.Union(values.map((value) => Type.Literal(value)) as TLiteral<Values[number]>[], { description });

const FollowedPart = Type.Object(
  {
    codeTitle: CodeTitle,
    part: CodePart,
    after: Type.String({
      pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      description: 'Versions dated or issued after this day are recorded.',
    }),
  },
  Closed,
);

// published-text.amendment v1 -----------------------------------------------------------------------------------
export const PublishedTextAmendmentObservationV1Schema = Type.Object(
  {
    ...observationHeader('published-text.amendment', 1),
    subject: subjectOf(publishedSubjects),
    occurredAt: UtcTime,
    ...observationProvenance,
    values: Type.Object(
      {
        codeTitle: CodeTitle,
        part: CodePart,
        unit: oneOf(['section', 'appendix'], 'What the version is a version of.'),
        identifier: Words(200, 'The section’s number, such as 107.51, or the appendix’s name, as published.'),
        heading: Words(500, 'The heading the publisher gives this version, runs of spaces made one.'),
        effectiveOn: Type.String({
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'The date the publisher gives the version (its amendment date).',
        }),
        issuedOn: Type.String({
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'The date the publisher issued the version.',
        }),
        removed: Type.Boolean({ description: 'The publisher marks the section as removed from this date.' }),
        readAt: Type.Optional(Address),
      },
      Closed,
    ),
  },
  {
    ...Closed,
    description:
      'One version of one section or appendix of the Code of Federal Regulations, as the publisher’s interface lists it. occurredAt is effectiveOn at 00:00 UTC.',
  },
);
export type PublishedTextAmendmentObservationV1 = Static<typeof PublishedTextAmendmentObservationV1Schema>;
export const publishedTextAmendmentV1: ObservationTypeDefinition = {
  type: 'published-text.amendment',
  version: 1,
  title: 'Published text amendment',
  timing: 'event',
  intervalRequired: false,
  subjectKinds: publishedSubjects,
  secondarySubjectKinds: [],
  readByRules: false,
  description:
    'A version of a section of published regulation text that its publisher lists, with the date it gives the version and the date it issued it.',
  mayInfer: [
    'The publisher’s interface lists a version of this section with these dates, this heading and this removed mark.',
  ],
  mayNotInfer: [
    'A version on file does not say that a rule quoting the section is wrong, out of date or superseded, or that it still applies: a person reads the new text.',
    'Only the section is known, never which paragraph of it changed.',
    'A section marked removed is not shown to have moved anywhere; the interface does not say where its words went.',
    'Absence of a version is not evidence that the text is unchanged: only a read on file says the publisher was asked, and when.',
    'A version the publisher marks as issuing the same content again is not recorded.',
  ],
  schema: PublishedTextAmendmentObservationV1Schema,
};

// published-text.document v1 ------------------------------------------------------------------------------------
export const publishedDocumentTypeValues = [
  'rule',
  'proposed_rule',
  'notice',
  'presidential_document',
  'other',
] as const;
export type PublishedDocumentType = (typeof publishedDocumentTypeValues)[number];

export const PublishedTextDocumentObservationV1Schema = Type.Object(
  {
    ...observationHeader('published-text.document', 1),
    subject: subjectOf(publishedSubjects),
    occurredAt: UtcTime,
    ...observationProvenance,
    values: Type.Object(
      {
        documentNumber: Type.String({ minLength: 1, maxLength: 40, pattern: '^[0-9A-Za-z][0-9A-Za-z.-]*$' }),
        documentType: oneOf(
          publishedDocumentTypeValues,
          'The publisher’s own type for the document, matched exactly; a type not known here is other. rule is the publisher’s type Rule, which it also gives documents that are not final rules.',
        ),
        sourceType: Words(100, 'The type exactly as published.'),
        action: Type.Optional(Words(500, 'The document’s action line exactly as published, kept for people.')),
        title: Words(500, 'The document’s title as published.'),
        publishedOn: CalendarDay,
        effectiveOn: Type.Optional(CalendarDay),
        regulationIdNumbers: Type.Array(Words(40, 'A regulation identifier number as published.'), { maxItems: 20 }),
        docketIds: Type.Array(Words(200, 'A docket id as published, misprints included.'), { maxItems: 20 }),
        parts: Type.Array(Type.Object({ codeTitle: CodeTitle, part: CodePart }, Closed), {
          maxItems: 200,
          description: 'The parts of the Code the publisher lists the document as citing.',
        }),
        correctionOf: Type.Optional(Words(40, 'The number of the document this one is published as a correction of.')),
        readAt: Address,
        follows: Type.Array(
          Words(60, 'An entry of the source’s configuration the document itself matches, such as RIN:2120-AL82.'),
          { minItems: 1, maxItems: 20, uniqueItems: true },
        ),
      },
      Closed,
    ),
  },
  {
    ...Closed,
    description:
      'One document the Federal Register published that carries a followed regulation identifier number or docket, or is of the publisher’s type Rule and cites a followed part. occurredAt is publishedOn at 00:00 UTC.',
  },
);
export type PublishedTextDocumentObservationV1 = Static<typeof PublishedTextDocumentObservationV1Schema>;
export const publishedTextDocumentV1: ObservationTypeDefinition = {
  type: 'published-text.document',
  version: 1,
  title: 'Published rulemaking document',
  timing: 'event',
  intervalRequired: false,
  subjectKinds: publishedSubjects,
  secondarySubjectKinds: [],
  readByRules: false,
  description:
    'A document its publisher lists in a followed rulemaking, with the publisher’s own type and action line for it.',
  mayInfer: [
    'The publisher lists this document, of this type, with this action line, published on this date.',
    'The document itself carries the followed identifiers named in follows.',
  ],
  mayNotInfer: [
    'A document of type rule is not shown to be a final rule: the publisher gives that type to notifications too. Its action line is the publisher’s words, kept for a person to read.',
    'The action line and the title are never matched on: the same kind of document is worded in several ways.',
    'A document on file does not say that a pack quoting the proposal is wrong, out of date or superseded.',
    'Absence of a document is not evidence that none was published: only a read on file says the publisher was asked, and when.',
  ],
  schema: PublishedTextDocumentObservationV1Schema,
};

// published-text.read v1 ----------------------------------------------------------------------------------------
export const PublishedTextReadObservationV1Schema = Type.Object(
  {
    ...observationHeader('published-text.read', 1),
    subject: subjectOf(publishedSubjects),
    occurredAt: UtcTime,
    ...observationProvenance,
    values: Type.Object(
      {
        interface: oneOf(
          ['code_versions', 'register_documents'],
          'Which publisher was asked: the Code’s list of versions, or the Federal Register’s documents.',
        ),
        following: Type.Object(
          {
            parts: Type.Array(FollowedPart, { maxItems: 50 }),
            regulationIdNumbers: Type.Array(Words(40, 'A regulation identifier number followed.'), { maxItems: 50 }),
            docketIds: Type.Array(Words(200, 'A docket followed.'), { maxItems: 50 }),
          },
          { ...Closed, description: 'What the source is configured to follow, as configured.' },
        ),
        outcome: oneOf(
          ['answered', 'failed'],
          'answered: every request of the read answered and could be read. failed: one did not.',
        ),
        reason: Type.Optional(Words(300, 'For a failed read, what the reading process says went wrong.')),
      },
      Closed,
    ),
  },
  {
    ...Closed,
    description:
      'One attempt to read a publisher of regulation text, and whether it answered. occurredAt is when the attempt ended.',
  },
);
export type PublishedTextReadObservationV1 = Static<typeof PublishedTextReadObservationV1Schema>;
export const publishedTextReadV1: ObservationTypeDefinition = {
  type: 'published-text.read',
  version: 1,
  title: 'Read of a publisher',
  timing: 'event',
  intervalRequired: false,
  subjectKinds: publishedSubjects,
  secondarySubjectKinds: [],
  readByRules: false,
  description:
    'An attempt by the reading process to read a publisher of regulation text for what the source follows, and whether the publisher answered.',
  mayInfer: [
    'The reading process asked the publisher for what following names, and the attempt ended at occurredAt with this outcome.',
    'An answered read was submitted after everything its answers held, so what the publisher listed then is on file.',
  ],
  mayNotInfer: [
    'A read is the reading process’s own statement; a failed read retains no bytes from the publisher.',
    'An answered read says the publisher answered, not that its answer was complete or right.',
    'No read on file for a time does not say the publisher was unchanged then.',
  ],
  schema: PublishedTextReadObservationV1Schema,
};

export const publishedTextTypesV1 = [publishedTextAmendmentV1, publishedTextDocumentV1, publishedTextReadV1] as const;
