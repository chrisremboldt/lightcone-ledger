import { Type, type Static } from '@sinclair/typebox';

// Question lists (docs/design/audit-question-lists.md): a named, versioned list of questions in sections that a pack
// file carries as data, and an audit is run from. The list is the organization's own; Ledger ships one invented
// example and none that claims to be a standard's or a regulator's.

const Closed = { additionalProperties: false };
const Words = (maxLength: number, description?: string) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S', ...(description ? { description } : {}) });

/** A section or question id a person reads and types, such as S1, Q7 or 3.2. Unique among its own in the list. */
export const QuestionIdSchema = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$' });

export const QuestionSchema = Type.Object(
  {
    id: QuestionIdSchema,
    text: Words(2000, 'The question, in the organization’s own words.'),
    reference: Type.Optional(
      Words(400, 'The passage of the organization’s own manual or procedure the question asks about.'),
    ),
  },
  Closed,
);
export type Question = Static<typeof QuestionSchema>;

export const QuestionSectionSchema = Type.Object(
  {
    id: QuestionIdSchema,
    title: Words(200),
    questions: Type.Array(QuestionSchema, { minItems: 1, maxItems: 200 }),
  },
  Closed,
);
export type QuestionSection = Static<typeof QuestionSectionSchema>;

export const QUESTION_LIST_MAX_QUESTIONS = 400;

export const QuestionListSchema = Type.Object(
  {
    id: Type.String({
      pattern: '^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)+$',
      maxLength: 200,
      description: 'The pack’s id, a dot and the list’s own name, such as example-ridge-audits.operations-audit.',
    }),
    version: Type.Integer({ minimum: 1, maximum: 100000 }),
    title: Words(200),
    description: Type.Optional(Words(2000)),
    sections: Type.Array(QuestionSectionSchema, { minItems: 1, maxItems: 50 }),
  },
  {
    ...Closed,
    description:
      'A question list a pack declares: questions in sections, each with an id a person reads. Any change, even to a word, is a new version of the list.',
  },
);
export type QuestionList = Static<typeof QuestionListSchema>;

export const RulePackQuestionListSchema = Type.Object(
  {
    ...QuestionListSchema.properties,
    digest: Type.String({
      pattern: '^[a-f0-9]{64}$',
      description: 'ledger.v6.sha256.jcs.1 over the list without its digest. A record run from the list names it.',
    }),
  },
  { ...Closed, description: 'A question list the pack version declares, with its digest.' },
);
export type RulePackQuestionList = Static<typeof RulePackQuestionListSchema>;

/**
 * What is wrong with a question list a pack declares, in plain words, or nothing: an id outside the pack's, a section
 * or a question numbered twice, or more questions than a record holds.
 */
export function questionListProblems(packId: string, list: QuestionList): string[] {
  const problems: string[] = [];
  if (!list.id.startsWith(`${packId}.`))
    problems.push(`Question list ${list.id} does not start with its pack id ${packId} and a dot.`);
  const repeated = (ids: string[]) => [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  for (const id of repeated(list.sections.map((section) => section.id)))
    problems.push(`Question list ${list.id} has two sections numbered ${id}.`);
  const questions = list.sections.flatMap((section) => section.questions.map((question) => question.id));
  for (const id of repeated(questions)) problems.push(`Question list ${list.id} has two questions numbered ${id}.`);
  if (questions.length > QUESTION_LIST_MAX_QUESTIONS)
    problems.push(
      `Question list ${list.id} has ${questions.length} questions; a list holds up to ${QUESTION_LIST_MAX_QUESTIONS}.`,
    );
  return problems;
}

/** A question list an organization may run an audit from: one a pack it adopted declares. */
export const OrganizationQuestionListSchema = Type.Object(
  {
    ...RulePackQuestionListSchema.properties,
    pack: Type.Object(
      { id: Type.String(), version: Type.Integer({ minimum: 1 }), title: Type.String() },
      { ...Closed, description: 'The adopted pack version that declares the list.' },
    ),
  },
  Closed,
);
export type OrganizationQuestionList = Static<typeof OrganizationQuestionListSchema>;

export const QuestionListsResponseSchema = Type.Object(
  {
    lists: Type.Array(OrganizationQuestionListSchema, {
      description:
        'The question lists declared by packs the organization has adopted, by id and then the newest version first.',
    }),
  },
  Closed,
);
export type QuestionListsResponse = Static<typeof QuestionListsResponseSchema>;
