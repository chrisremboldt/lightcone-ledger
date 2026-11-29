import { Type, type Static } from '@sinclair/typebox';

// An organization's own report form: the classifications a person cleared to read reports marks a safety report with,
// and the questions both report forms ask. Ledger ships no list and names no taxonomy. See
// docs/design/report-classification.md.

const Id = Type.String({ minLength: 1, maxLength: 200 });
const Digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const Time = Type.String({ format: 'date-time' });
const VersionNumber = Type.Integer({ minimum: 1, maximum: 100000 });
const Slug = Type.String({
  pattern: '^[a-z][a-z0-9_]{0,39}$',
  description:
    "The organization's own id: a lowercase letter, then lowercase letters, digits and _, up to 40 characters. Never removed and never reused; it is retired.",
});
const Text = (maxLength: number, description?: string) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S', ...(description ? { description } : {}) });
const strict = <T extends Parameters<typeof Type.Object>[0]>(properties: T, description?: string) =>
  Type.Object(properties, { additionalProperties: false, ...(description ? { description } : {}) });
const Retired = Type.Optional(
  Type.Literal(true, { description: 'No longer offered. What was recorded with it keeps it.' }),
);

export const REPORT_FORM_LIMITS = {
  /** The most classifications a form lists, retired ones included. */
  classifications: 60,
  /** The most questions a form lists, retired ones included: it is filled on a phone, by someone who was not asked to. */
  questions: 8,
  /** The most choices a question lists, retired ones included. */
  choices: 12,
  /** The longest answer to a text question, and the longest note on a classification. */
  text: 500,
  /** The most classifications one report is marked with at a time. */
  perReport: 5,
  /** The most months one count of reports by classification covers. */
  countMonths: 36,
} as const;

export const ReportFormClassificationSchema = strict({
  id: Slug,
  label: Text(80),
  meaning: Type.Optional(Text(300, 'What the organization means by it, for the people who classify.')),
  retired: Retired,
});
export type ReportFormClassification = Static<typeof ReportFormClassificationSchema>;

const questionFields = {
  id: Slug,
  label: Text(200, 'The question, as the reporter reads it.'),
  help: Type.Optional(Text(300)),
  retired: Retired,
};
export const ReportFormQuestionSchema = Type.Union(
  [
    strict({
      ...questionFields,
      kind: Type.Literal('choice'),
      choices: Type.Array(strict({ id: Slug, label: Text(80), retired: Retired }), {
        minItems: 2,
        maxItems: REPORT_FORM_LIMITS.choices,
      }),
    }),
    strict({ ...questionFields, kind: Type.Literal('text') }),
  ],
  {
    description:
      'A question the report forms ask: one of a closed set of answers, or a short text. Every question is optional; none can be made required.',
  },
);
export type ReportFormQuestion = Static<typeof ReportFormQuestionSchema>;

export const ReportFormBodySchema = strict(
  {
    classifications: Type.Array(ReportFormClassificationSchema, { maxItems: REPORT_FORM_LIMITS.classifications }),
    questions: Type.Array(ReportFormQuestionSchema, { maxItems: REPORT_FORM_LIMITS.questions }),
  },
  "sms.report-form.1: the organization's own classifications for safety reports and the questions its report forms ask. At least one of either. People who open a reporting link see the questions.",
);
export type ReportFormBody = Static<typeof ReportFormBodySchema>;

/** A version of a record, pinned by the digest of its body. */
export const ReportFormVersionRefSchema = strict({ recordId: Id, versionNumber: VersionNumber, bodyDigest: Digest });
export type ReportFormVersionRef = Static<typeof ReportFormVersionRefSchema>;

/** A question as a report form shows it: only what is offered now. */
export const OfferedQuestionSchema = Type.Union([
  strict({
    id: Slug,
    label: Type.String(),
    help: Type.Optional(Type.String()),
    kind: Type.Literal('choice'),
    choices: Type.Array(strict({ id: Slug, label: Type.String() })),
  }),
  strict({ id: Slug, label: Type.String(), help: Type.Optional(Type.String()), kind: Type.Literal('text') }),
]);
export type OfferedQuestion = Static<typeof OfferedQuestionSchema>;

export const ReportFormQuestionsSchema = strict(
  {
    questions: Type.Array(OfferedQuestionSchema, { maxItems: REPORT_FORM_LIMITS.questions }),
    questionsDigest: Type.String({
      pattern: '^[a-f0-9]{64}$',
      description: 'The SHA-256 of the questions as listed. A report that answers them sends it back.',
    }),
  },
  'The questions the organization’s report form asks now, and nothing else. An empty list when it asks none.',
);
export type ReportFormQuestions = Static<typeof ReportFormQuestionsSchema>;

/** An answer as a report form sends it: a choice by its id, or a text. */
export const SubmittedAnswerSchema = Type.Union([
  strict({ questionId: Slug, choice: Slug }),
  strict({ questionId: Slug, text: Text(REPORT_FORM_LIMITS.text) }),
]);
export type SubmittedAnswer = Static<typeof SubmittedAnswerSchema>;

/** An answer as a report keeps it, in its protected content: the question's words and the chosen label are copied. */
export const ReportAnswerSchema = Type.Union([
  strict({ questionId: Slug, question: Text(200), choice: strict({ id: Slug, label: Text(80) }) }),
  strict({ questionId: Slug, question: Text(200), text: Text(REPORT_FORM_LIMITS.text) }),
]);
export type ReportAnswer = Static<typeof ReportAnswerSchema>;

export const ReportClassifySchema = strict(
  {
    classifications: Type.Array(Slug, {
      maxItems: REPORT_FORM_LIMITS.perReport,
      uniqueItems: true,
      description:
        'Classifications the form in force offers. The first record on a report names at least one; a later one may name none, which withdraws the classification.',
    }),
    note: Type.Optional(Text(REPORT_FORM_LIMITS.text)),
    expectedSequence: Type.Integer({
      minimum: 0,
      maximum: 100000,
      description: 'How many classification records the person was shown. If another was recorded since, 409.',
    }),
  },
  'Classify a safety report. Recorded beside the report, which is never changed; changing a classification is another record.',
);
export type ReportClassify = Static<typeof ReportClassifySchema>;

const PersonRef = strict({ id: Id, name: Type.String() });
export const ReportClassificationSchema = strict(
  {
    id: Id,
    sequence: Type.Integer({ minimum: 1 }),
    classifications: Type.Array(
      strict({
        id: Slug,
        label: Type.String({ description: 'As the form in force words it.' }),
        offered: Type.Boolean({ description: 'False once the form in force retired it.' }),
      }),
    ),
    note: Type.Union([Type.String(), Type.Null()]),
    form: ReportFormVersionRefSchema,
    contentDigest: Digest,
    recordedBy: PersonRef,
    recordedAt: Time,
  },
  'One classification record of a safety report. The latest is the report’s classification; all are its history.',
);
export type ReportClassification = Static<typeof ReportClassificationSchema>;

export const ReportClassifiedResponseSchema = strict(
  {
    classification: strict({
      id: Id,
      recordId: Id,
      sequence: Type.Integer({ minimum: 1 }),
      contentDigest: Digest,
      recordedAt: Time,
    }),
  },
  'What the journal keeps of a classification: the report, the sequence and a salted digest. Never what it names.',
);
export type ReportClassifiedResponse = Static<typeof ReportClassifiedResponseSchema>;

/** The form in force, for the people who classify and who edit it. */
export const ReportFormInForceResponseSchema = strict(
  {
    form: Type.Union([
      strict({
        recordId: Id,
        title: Type.String(),
        versionNumber: VersionNumber,
        bodyDigest: Digest,
        body: ReportFormBodySchema,
        adoptedBy: PersonRef,
        adoptedAt: Time,
      }),
      Type.Null(),
    ]),
    /** Every report form record, newest first, so a person finds the draft to revise. */
    records: Type.Array(
      strict({ id: Id, title: Type.String(), status: Type.String(), versionNumber: VersionNumber, updatedAt: Time }),
    ),
  },
  'The report form in force (the version the latest adoption names) or null, and the organization’s report form records.',
);
export type ReportFormInForceResponse = Static<typeof ReportFormInForceResponseSchema>;

/** What the signer of a report form's adoption is shown, and signs. */
export const REPORT_FORM_ADOPTION_NOTICE =
  'People who open a reporting link will see these questions. Every question is optional. A question about a role, a base or an aircraft narrows who sent a report.';

/** What the schema cannot say. The API, the web form and the command-line client share it. */
export function reportFormProblems(form: ReportFormBody): string[] {
  const problems: string[] = [];
  if (!form.classifications.length && !form.questions.length)
    problems.push('A report form has at least one classification or one question.');
  const repeated = (ids: string[]) => ids.filter((id, at) => ids.indexOf(id) !== at);
  for (const id of new Set(repeated(form.classifications.map((entry) => entry.id))))
    problems.push(`Two classifications have the id ${id}.`);
  for (const id of new Set(repeated(form.questions.map((entry) => entry.id))))
    problems.push(`Two questions have the id ${id}.`);
  for (const question of form.questions) {
    if (question.kind !== 'choice') continue;
    for (const id of new Set(repeated(question.choices.map((choice) => choice.id))))
      problems.push(`Two choices of the question ${question.id} have the id ${id}.`);
    if (!question.retired && question.choices.filter((choice) => !choice.retired).length < 2)
      problems.push(`The question ${question.id} offers fewer than two choices; offer two, or retire the question.`);
  }
  return problems;
}

/**
 * What a new version leaves out or changes of what the form in force lists, in words. An id is never removed and never
 * reused: it is retired. Empty when the version may be adopted over the one in force.
 */
export function reportFormIdsDropped(inForce: ReportFormBody, next: ReportFormBody): string[] {
  const dropped: string[] = [];
  const classifications = new Set(next.classifications.map((entry) => entry.id));
  for (const entry of inForce.classifications)
    if (!classifications.has(entry.id)) dropped.push(`the classification ${entry.id}`);
  for (const question of inForce.questions) {
    const kept = next.questions.find((entry) => entry.id === question.id);
    if (!kept) dropped.push(`the question ${question.id}`);
    else if (kept.kind !== question.kind)
      dropped.push(`the question ${question.id}, which was a ${question.kind} question`);
    else if (question.kind === 'choice' && kept.kind === 'choice') {
      const choices = new Set(kept.choices.map((choice) => choice.id));
      for (const choice of question.choices)
        if (!choices.has(choice.id)) dropped.push(`the choice ${choice.id} of the question ${question.id}`);
    }
  }
  return dropped;
}

/** The questions a form offers now, as both report forms show them: nothing retired, and no word about what is. */
export function offeredQuestions(form: ReportFormBody): OfferedQuestion[] {
  return form.questions
    .filter((question) => !question.retired)
    .map((question): OfferedQuestion => {
      const shown = { id: question.id, label: question.label, ...(question.help ? { help: question.help } : {}) };
      return question.kind === 'choice'
        ? {
            ...shown,
            kind: 'choice',
            choices: question.choices
              .filter((choice) => !choice.retired)
              .map((choice) => ({ id: choice.id, label: choice.label })),
          }
        : { ...shown, kind: 'text' };
    });
}

/** The classifications a form offers the person classifying now. */
export function offeredClassifications(form: ReportFormBody): ReportFormClassification[] {
  return form.classifications.filter((entry) => !entry.retired);
}
