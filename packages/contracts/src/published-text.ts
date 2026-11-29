import { Type, type Static, type TLiteral } from '@sinclair/typebox';
import { publishedDocumentTypeValues, type PublishedDocumentType } from './observations/published-text-v1.js';

/**
 * Where a pack's text is published, and what the publisher has listed since (docs/design/published-text-changes.md).
 * A pack states it beside its versions, outside their digests; the coverage read joins it with what is on file.
 */

const Closed = { additionalProperties: false } as const;
const Id = Type.String({ minLength: 1, maxLength: 200 });
const Day = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const CodeTitle = Type.Integer({ minimum: 1, maximum: 99 });
const CodePart = Type.String({ pattern: '^[0-9][0-9A-Za-z]{0,9}$' });
const Sentence = Type.String({ minLength: 1, maxLength: 2000 });
const Address = Type.String({ minLength: 10, maxLength: 1000 });

export const RulePackCodePublicationSchema = Type.Object(
  {
    kind: Type.Literal('code'),
    title: CodeTitle,
    part: CodePart,
    editionDate: Type.String({
      pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      description: 'The day the quoted edition is revised as of: it holds the text in effect on that day.',
    }),
  },
  { ...Closed, description: 'An edition of a part of the Code of Federal Regulations.' },
);
export const RulePackRulemakingPublicationSchema = Type.Object(
  {
    kind: Type.Literal('rulemaking'),
    regulationIdNumbers: Type.Array(Type.String({ pattern: '^\\d{4}-[A-Z]{2}\\d{2}$' }), {
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
      description: 'The regulation identifier numbers (RIN) the rulemaking’s documents carry; the first names it.',
    }),
    docketId: Type.String({ pattern: '^[A-Z0-9][A-Z0-9-]{2,60}$', description: 'The docket, such as FAA-2025-1908.' }),
    quotedDocument: Type.Object(
      { number: Type.String({ minLength: 1, maxLength: 40 }), publishedOn: Day },
      { ...Closed, description: 'The Federal Register document the pack quotes.' },
    ),
    proposes: Type.Optional(
      Type.Object(
        { title: CodeTitle, part: CodePart },
        { ...Closed, description: 'The part of the Code the quoted sections would become.' },
      ),
    ),
  },
  { ...Closed, description: 'A document of a rulemaking: proposed text, not in force.' },
);
export const RulePackPublicationSchema = Type.Union([
  RulePackCodePublicationSchema,
  RulePackRulemakingPublicationSchema,
]);
export type RulePackPublication = Static<typeof RulePackPublicationSchema>;

export const RulePackPublishedAsSchema = Type.Object(
  {
    sourceId: Id,
    publication: RulePackPublicationSchema,
    sections: Type.Optional(
      Type.Record(Id, Id, {
        description:
          'For a pack version that declares no sections: the section each rule quoting this source quotes, by rule id.',
      }),
    ),
  },
  {
    ...Closed,
    description:
      'What one retained source of a pack version is an edition of. Stated beside the pack, outside its digest; a pack that states none is not followed.',
  },
);
export type RulePackPublishedAs = Static<typeof RulePackPublishedAsSchema>;

/** A recorded read is called old after this long; a six-hour poll then missed its reads for two days. */
export const PUBLISHED_TEXT_READ_OLD_HOURS = 48;

export const TextChangeSchema = Type.Object(
  {
    section: Id,
    effectiveOn: Day,
    issuedOn: Day,
    removed: Type.Boolean(),
    sentence: Sentence,
    readAt: Type.Optional(Address),
  },
  {
    ...Closed,
    description:
      'A version of the section the rule quotes that the publisher lists after the edition the pack quotes, or, for a pack quoting a proposal, the section as the Code now holds it. The sentence is what a person reads; it says nothing about the rule.',
  },
);
export type TextChange = Static<typeof TextChangeSchema>;

export const PublishedDocumentLineSchema = Type.Object(
  {
    documentNumber: Type.String(),
    documentType: Type.Union(
      publishedDocumentTypeValues.map((value) => Type.Literal(value)) as TLiteral<PublishedDocumentType>[],
    ),
    publishedOn: Day,
    line: Sentence,
    readAt: Address,
    notice: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 2000,
        description:
          'For a document of the publisher’s type Rule: the sentences shown above the list, quoting its action line.',
      }),
    ),
  },
  Closed,
);
export type PublishedDocumentLine = Static<typeof PublishedDocumentLineSchema>;

export const PublishedTextCoverageSchema = Type.Object(
  {
    sourceId: Id,
    publication: RulePackPublicationSchema,
    lines: Type.Array(Sentence, {
      minItems: 1,
      maxItems: 10,
      description:
        'What is published and when each publisher was last read, in the organization’s time zone. Every sentence that implies no change names the read it rests on.',
    }),
    changedSections: Type.Integer({
      minimum: 0,
      description: 'How many sections this pack quotes have a line beside a rule.',
    }),
    documents: Type.Array(PublishedDocumentLineSchema, {
      maxItems: 200,
      description: 'For a rulemaking: the documents published in it after the one the pack quotes, newest first.',
    }),
    follow: Type.Object(
      {
        code: Type.Optional(Type.String()),
        register: Type.Optional(Type.String()),
      },
      {
        ...Closed,
        description:
          'The --publications value each adapter takes to follow this publication: code for published-code-amendments, register for published-register-documents.',
      },
    ),
  },
  Closed,
);
export type PublishedTextCoverage = Static<typeof PublishedTextCoverageSchema>;
