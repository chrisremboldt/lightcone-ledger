import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';
import type { OrganizationQuestionList, QuestionList } from './question-lists.js';

// Safety assurance records (docs/design/assurance-records.md): one record kind whose type selects the fields it asks
// for. The validation here is the one the web form and the domain both use.

const Id = Type.String({ minLength: 1, maxLength: 200 });
const Day = Type.String({ format: 'date', description: 'A calendar day, YYYY-MM-DD.' });
const Text = (maxLength: number, description?: string) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S', ...(description ? { description } : {}) });
const literals = <const T extends readonly string[]>(values: T) =>
  Type.Union(values.map((value) => Type.Literal(value))) as TUnion<TLiteral<T[number]>[]>;
const strict = <T extends Parameters<typeof Type.Object>[0]>(properties: T, description?: string) =>
  Type.Object(properties, { additionalProperties: false, ...(description ? { description } : {}) });

export const assuranceTypeValues = [
  'audit',
  'program_evaluation',
  'occurrence_investigation',
  'noncompliance_investigation',
  'management_review',
  'change_assessment',
  'hazard_notice_sent',
  'hazard_notice_received',
] as const;
export type AssuranceType = (typeof assuranceTypeValues)[number];

/** The fields only some types ask for. */
export const assuranceTypeFieldValues = ['occurredOn', 'fromReport', 'system', 'counterpart'] as const;
export type AssuranceTypeField = (typeof assuranceTypeFieldValues)[number];

export interface AssuranceTypeDefinition {
  /** What a person calls a record of this type. */
  title: string;
  /** The § 5.97 class the record carries. */
  recordClass: 'safety_assurance_output' | 'srm_output' | 'safety_communication';
  /** The type's own fields, each required or optional. */
  fields: Partial<Record<AssuranceTypeField, 'required' | 'optional'>>;
  /** Whether a record of this type lists causes and contributing factors. */
  causes?: true;
  /** Whether a record of this type may be run from a question list. */
  questionList?: true;
}

export const assuranceTypes: Record<AssuranceType, AssuranceTypeDefinition> = {
  audit: {
    title: 'Audit of operational processes and systems',
    recordClass: 'safety_assurance_output',
    fields: {},
    questionList: true,
  },
  program_evaluation: {
    title: 'Evaluation of the safety program',
    recordClass: 'safety_assurance_output',
    fields: {},
    questionList: true,
  },
  occurrence_investigation: {
    title: 'Investigation of an incident or accident',
    recordClass: 'safety_assurance_output',
    fields: { occurredOn: 'required', fromReport: 'optional' },
    causes: true,
  },
  noncompliance_investigation: {
    title: 'Investigation of a report of possible non-compliance',
    recordClass: 'safety_assurance_output',
    fields: { fromReport: 'optional' },
    causes: true,
  },
  management_review: {
    title: 'Review of safety performance by the accountable executive',
    recordClass: 'safety_assurance_output',
    fields: {},
  },
  change_assessment: {
    title: 'Assessment of a new or changed system',
    recordClass: 'srm_output',
    fields: { system: 'required' },
    causes: true,
  },
  hazard_notice_sent: {
    title: 'Hazard notice sent to another organization',
    recordClass: 'safety_communication',
    fields: { counterpart: 'required' },
  },
  hazard_notice_received: {
    title: 'Hazard notice received from another organization',
    recordClass: 'safety_communication',
    fields: { counterpart: 'required' },
  },
};

/** A cause, finding or action id a person reads and types, such as C1, F1 or A2. Unique among its own in the record. */
export const AssuranceItemIdSchema = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$' });

export const assuranceCauseKindValues = ['cause', 'contributing_factor'] as const;
export type AssuranceCauseKind = (typeof assuranceCauseKindValues)[number];
/** What a person calls each kind of cause. */
export const assuranceCauseKindWords: Record<AssuranceCauseKind, string> = {
  cause: 'Cause',
  contributing_factor: 'Contributing factor',
};

export const AssuranceCauseSchema = strict(
  {
    id: AssuranceItemIdSchema,
    kind: literals(assuranceCauseKindValues),
    statement: Text(2000, 'The cause or contributing factor, in the person’s own words.'),
  },
  'A cause or a contributing factor: the result of whatever method the organization uses, as a statement findings and actions can name.',
);
export type AssuranceCause = Static<typeof AssuranceCauseSchema>;

export const AssuranceFindingSchema = strict({
  id: AssuranceItemIdSchema,
  text: Text(4000),
  causeIds: Type.Optional(
    Type.Array(AssuranceItemIdSchema, { minItems: 1, maxItems: 50, description: 'The causes behind the finding.' }),
  ),
  questionId: Type.Optional(
    Type.String({
      pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$',
      description: 'The question of the record’s list the finding came from.',
    }),
  ),
});
export type AssuranceFinding = Static<typeof AssuranceFindingSchema>;

export const AssuranceActionSchema = strict(
  {
    id: AssuranceItemIdSchema,
    what: Text(2000, 'What is to be done.'),
    ownerId: Id,
    dueOn: Day,
    findingId: Type.Optional(AssuranceItemIdSchema),
    causeId: Type.Optional(AssuranceItemIdSchema),
    checkBy: Type.Optional(
      Type.String({ format: 'date', description: 'The day by which the action’s effect is to be checked.' }),
    ),
    checkOwnerId: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: 'Who checks the effect, when it is not the action’s owner.',
      }),
    ),
    followsActionId: Type.Optional(
      Type.String({
        pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$',
        description:
          'The earlier action of this record this one follows: a further action after one that did not work.',
      }),
    ),
  },
  'An action the record sets: what is to be done, by whom, by when, and optionally the finding it answers, the cause it addresses, the day by which its effect is to be checked and the earlier action it follows.',
);

export const assuranceCheckResultValues = ['effective', 'not_effective', 'not_yet'] as const;
export type AssuranceCheckResult = (typeof assuranceCheckResultValues)[number];
/** The result of a check, as a person reads it. The words are the person's own finding, never a result of Ledger's. */
export const assuranceCheckResultWords: Record<AssuranceCheckResult, string> = {
  effective: 'Had the effect intended',
  not_effective: 'Did not have the effect intended',
  not_yet: 'Could not be told yet',
};
export type AssuranceAction = Static<typeof AssuranceActionSchema>;

export const assuranceAnswerValues = ['nothing_found', 'something_found', 'not_looked_at', 'does_not_apply'] as const;
export type AssuranceAnswer = (typeof assuranceAnswerValues)[number];
/** An answer as a person reads it. The words are the auditor's own answer, never a result of Ledger's. */
export const assuranceAnswerWords: Record<AssuranceAnswer, string> = {
  nothing_found: 'Looked at, nothing found',
  something_found: 'Looked at, something found',
  not_looked_at: 'Not looked at',
  does_not_apply: 'Does not apply here',
};

export const AssuranceQuestionSchema = strict({
  id: AssuranceItemIdSchema,
  text: Text(2000),
  reference: Type.Optional(Text(400)),
  answer: Type.Optional(literals(assuranceAnswerValues)),
  note: Type.Optional(Text(2000, 'The auditor’s note on the question.')),
});
export type AssuranceQuestion = Static<typeof AssuranceQuestionSchema>;

export const AssuranceQuestionListSchema = strict(
  {
    id: Type.String({ pattern: '^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)+$', maxLength: 200 }),
    version: Type.Integer({ minimum: 1, maximum: 100000 }),
    digest: Type.String({ pattern: '^[a-f0-9]{64}$', description: 'The digest of the list as its pack declares it.' }),
    title: Text(200),
    description: Type.Optional(Text(2000)),
    pack: strict({ id: Type.String({ minLength: 1, maxLength: 200 }), version: Type.Integer({ minimum: 1 }) }),
    sections: Type.Array(
      strict({
        id: AssuranceItemIdSchema,
        title: Text(200),
        questions: Type.Array(AssuranceQuestionSchema, { minItems: 1, maxItems: 200 }),
      }),
      { minItems: 1, maxItems: 50 },
    ),
  },
  'The question list the record was run from, copied whole when the list was chosen, with the answer and note given to each question. The record stands by itself whatever becomes of the list.',
);
export type AssuranceQuestionList = Static<typeof AssuranceQuestionListSchema>;

export const AssuranceBodySchema = strict(
  {
    assuranceType: literals(assuranceTypeValues),
    performedOn: Day,
    completedOn: Type.Optional(Day),
    scope: Text(4000, 'What the activity covered.'),
    examined: Text(8000, 'What it looked at: processes, records, flights, places or people.'),
    causes: Type.Optional(
      Type.Array(AssuranceCauseSchema, {
        minItems: 1,
        maxItems: 50,
        description:
          'Causes and contributing factors, on the types that list them. A record with none leaves this out.',
      }),
    ),
    questionList: Type.Optional(AssuranceQuestionListSchema),
    findings: Type.Array(AssuranceFindingSchema, { maxItems: 50 }),
    actions: Type.Array(AssuranceActionSchema, { maxItems: 50 }),
    occurredOn: Type.Optional(Day),
    fromReport: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: 'The safety report an investigation started from. Linked, never copied.',
      }),
    ),
    system: Type.Optional(Text(2000, 'The system or change described and analysed.')),
    counterpart: Type.Optional(Text(200, 'The other organization a hazard notice went to or came from.')),
  },
  'sms.assurance.1: a safety assurance record. Its type is fixed when it is opened and selects the fields it asks for.',
);
export type AssuranceBody = Static<typeof AssuranceBodySchema>;

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (value: string) =>
  dayPattern.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

function duplicates(ids: string[]): string[] {
  return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
}

/**
 * What is wrong with an assurance body, in plain words, or nothing. `today` is the organization's current day
 * (YYYY-MM-DD); a date after it is refused. Shape is checked by the schema; this checks what the schema cannot.
 */
export function assuranceBodyProblems(body: AssuranceBody, today: string): string[] {
  const problems: string[] = [];
  const definition = assuranceTypes[body.assuranceType];
  if (!definition) return ['Choose what kind of safety assurance record this is.'];
  for (const field of assuranceTypeFieldValues) {
    const asked = definition.fields[field];
    const given = body[field] !== undefined;
    if (!asked && given) problems.push(`${withArticle(definition.title)} does not record ${fieldWords[field]}.`);
    if (asked === 'required' && !given) problems.push(`Give ${fieldWords[field]}.`);
  }
  const days: [string, string | undefined][] = [
    ['the date it was performed', body.performedOn],
    ['the date it was completed', body.completedOn],
    ['when the occurrence happened', body.occurredOn],
  ];
  for (const [words, value] of days) {
    if (value === undefined) continue;
    if (!validDay(value)) problems.push(`Give ${words} as a date.`);
    else if (value > today) problems.push(`${capitalize(words)} cannot be in the future.`);
  }
  if (body.completedOn && body.completedOn < body.performedOn)
    problems.push('The date it was completed cannot be before the date it was performed.');
  if (body.causes && !definition.causes) problems.push(`${withArticle(definition.title)} does not record causes.`);
  for (const id of duplicates((body.causes ?? []).map((cause) => cause.id)))
    problems.push(`Two causes are numbered ${id}.`);
  for (const id of duplicates(body.findings.map((finding) => finding.id)))
    problems.push(`Two findings are numbered ${id}.`);
  for (const id of duplicates(body.actions.map((action) => action.id)))
    problems.push(`Two actions are numbered ${id}.`);
  const causes = new Set((body.causes ?? []).map((cause) => cause.id));
  for (const finding of body.findings) {
    for (const id of duplicates(finding.causeIds ?? []))
      problems.push(`Finding ${finding.id} names cause ${id} twice.`);
    for (const id of new Set(finding.causeIds ?? []))
      if (!causes.has(id)) problems.push(`Finding ${finding.id} names cause ${id}, which this record does not hold.`);
  }
  if (body.questionList && !definition.questionList)
    problems.push(`${withArticle(definition.title)} is not run from a question list.`);
  const questions = new Set(assuranceQuestions(body).map((question) => question.id));
  for (const id of duplicates(assuranceQuestions(body).map((question) => question.id)))
    problems.push(`Two questions of the list are numbered ${id}.`);
  for (const finding of body.findings)
    if (finding.questionId && !questions.has(finding.questionId))
      problems.push(
        body.questionList
          ? `Finding ${finding.id} comes from question ${finding.questionId}, which the list does not hold.`
          : `Finding ${finding.id} names question ${finding.questionId}, and this record was not run from a list.`,
      );
  const findings = new Set(body.findings.map((finding) => finding.id));
  for (const action of body.actions) {
    if (!validDay(action.dueOn)) problems.push(`Give action ${action.id} a due date.`);
    if (action.findingId && !findings.has(action.findingId))
      problems.push(`Action ${action.id} answers finding ${action.findingId}, which this record does not hold.`);
    if (action.causeId && !causes.has(action.causeId))
      problems.push(`Action ${action.id} addresses cause ${action.causeId}, which this record does not hold.`);
    if (action.checkBy !== undefined && !validDay(action.checkBy))
      problems.push(`Give the day by which the effect of action ${action.id} is to be checked as a date.`);
    else if (action.checkBy !== undefined && validDay(action.dueOn) && action.checkBy < action.dueOn)
      problems.push(`The effect of action ${action.id} cannot be checked before the action is due.`);
    if (action.followsActionId === action.id) problems.push(`Action ${action.id} cannot follow itself.`);
    else if (action.followsActionId && !body.actions.some((other) => other.id === action.followsActionId))
      problems.push(`Action ${action.id} follows action ${action.followsActionId}, which this record does not hold.`);
  }
  return problems;
}

/** Whether a record of this type may be run from a question list. */
export function assuranceTypeTakesQuestionList(type: AssuranceType): boolean {
  return assuranceTypes[type]?.questionList === true;
}

/** Every question of the list a record was run from, in the list's order, with its section's title. */
export function assuranceQuestions(
  body: Pick<AssuranceBody, 'questionList'>,
): (AssuranceQuestion & { section: string })[] {
  return (body.questionList?.sections ?? []).flatMap((section) =>
    section.questions.map((question) => ({ ...question, section: section.title })),
  );
}

/** The questions answered "not looked at": what the record says the audit did not cover. */
export function questionsNotLookedAt(body: Pick<AssuranceBody, 'questionList'>) {
  return assuranceQuestions(body).filter((question) => question.answer === 'not_looked_at');
}

/**
 * What stands between a record run from a list and its signature, in plain words, or nothing: a question with no
 * answer, and a question answered "something found" that no finding comes from. A draft may be saved with both.
 */
export function assuranceSigningProblems(body: AssuranceBody): string[] {
  const questions = assuranceQuestions(body);
  const unanswered = questions.filter((question) => !question.answer).map((question) => question.id);
  const linked = new Set(body.findings.flatMap((finding) => (finding.questionId ? [finding.questionId] : [])));
  return [
    ...(unanswered.length
      ? [
          `${unanswered.length === 1 ? 'Question' : 'Questions'} ${unanswered.join(', ')} ${unanswered.length === 1 ? 'has' : 'have'} no answer. Answer each; one not looked at is answered so.`,
        ]
      : []),
    ...questions
      .filter((question) => question.answer === 'something_found' && !linked.has(question.id))
      .map(
        (question) =>
          `Question ${question.id} says something was found. Record the finding and link it to the question.`,
      ),
  ];
}

/** The list a record carries, without the answers and notes: what the list's digest is taken over. */
export function questionListOfRecord(list: AssuranceQuestionList): QuestionList {
  return {
    id: list.id,
    version: list.version,
    title: list.title,
    ...(list.description ? { description: list.description } : {}),
    sections: list.sections.map((section) => ({
      id: section.id,
      title: section.title,
      questions: section.questions.map(({ id, text, reference }) => ({
        id,
        text,
        ...(reference ? { reference } : {}),
      })),
    })),
  };
}

/** A list as a record opened from it carries it: every question copied, none answered yet. */
export function questionListForRecord(list: OrganizationQuestionList): AssuranceQuestionList {
  return {
    id: list.id,
    version: list.version,
    digest: list.digest,
    title: list.title,
    ...(list.description ? { description: list.description } : {}),
    pack: { id: list.pack.id, version: list.pack.version },
    sections: list.sections.map((section) => ({
      id: section.id,
      title: section.title,
      questions: section.questions.map((question) => ({ ...question })),
    })),
  };
}

/** Whether a record of this type lists causes and contributing factors. */
export function assuranceTypeListsCauses(type: AssuranceType): boolean {
  return assuranceTypes[type]?.causes === true;
}

const fieldWords: Record<AssuranceTypeField, string> = {
  occurredOn: 'when the occurrence happened',
  fromReport: 'a safety report it started from',
  system: 'the system or change it describes',
  counterpart: 'the other organization',
};

const capitalize = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
const withArticle = (title: string) => `${/^[aeiou]/i.test(title) ? 'An' : 'A'} ${title.toLowerCase()}`;

/** The day after `day`, at midnight UTC: an action due on `day` is overdue from then. */
export function assuranceActionOverdueAt(day: string): string {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

/** A finding or action of an assurance record, as a hazard's origin names it. */
export const AssuranceItemRefSchema = strict({ kind: literals(['finding', 'action']), id: AssuranceItemIdSchema });
export type AssuranceItemRef = Static<typeof AssuranceItemRefSchema>;
