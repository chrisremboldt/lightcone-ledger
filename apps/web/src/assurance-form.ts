import {
  assuranceBodyProblems,
  assuranceTypeListsCauses,
  assuranceTypeTakesQuestionList,
  assuranceTypes,
  type AssuranceAnswer,
  type AssuranceBody,
  type AssuranceQuestionList,
  type AssuranceCauseKind,
  type AssuranceType,
  type AssuranceTypeField,
} from '@ledger/contracts';

// The safety assurance record form: what a person typed, turned into the body Ledger records, with every problem in
// plain words before anything is sent. The type selects which of its own fields the form asks for.

export interface AssuranceCauseRow {
  id: string;
  kind: AssuranceCauseKind;
  statement: string;
}
export interface AssuranceFindingRow {
  id: string;
  text: string;
  /** The causes behind the finding. */
  causeIds: string[];
  /** The question of the record's list the finding came from, or none. */
  questionId: string;
}
export interface AssuranceActionRow {
  id: string;
  what: string;
  ownerId: string;
  dueOn: string;
  findingId: string;
  causeId: string;
  /** The day by which the action's effect is to be checked, or none. */
  checkBy: string;
  /** Who checks the effect when it is not the owner, or none. */
  checkOwnerId: string;
  /** The earlier action this one follows, or none. */
  followsActionId: string;
}

/** A new action row with nothing typed, following an earlier action when one is named. */
export function emptyActionRow(id: string, followsActionId = ''): AssuranceActionRow {
  return {
    id,
    what: '',
    ownerId: '',
    dueOn: '',
    findingId: '',
    causeId: '',
    checkBy: '',
    checkOwnerId: '',
    followsActionId,
  };
}
export interface AssuranceFormState {
  assuranceType: AssuranceType;
  title: string;
  performedOn: string;
  completedOn: string;
  scope: string;
  examined: string;
  occurredOn: string;
  fromReport: string;
  system: string;
  counterpart: string;
  causes: AssuranceCauseRow[];
  /** The list the record is run from, with the answers and notes typed so far, or none. */
  questionList: AssuranceQuestionList | null;
  findings: AssuranceFindingRow[];
  actions: AssuranceActionRow[];
}

export function emptyAssuranceForm(assuranceType: AssuranceType = 'audit'): AssuranceFormState {
  return {
    assuranceType,
    title: '',
    performedOn: '',
    completedOn: '',
    scope: '',
    examined: '',
    occurredOn: '',
    fromReport: '',
    system: '',
    counterpart: '',
    causes: [],
    questionList: null,
    findings: [],
    actions: [],
  };
}

/** The form holding a recorded version, to revise it. */
export function assuranceFormFrom(title: string, body: AssuranceBody): AssuranceFormState {
  return {
    assuranceType: body.assuranceType,
    title,
    performedOn: body.performedOn,
    completedOn: body.completedOn ?? '',
    scope: body.scope,
    examined: body.examined,
    occurredOn: body.occurredOn ?? '',
    fromReport: body.fromReport ?? '',
    system: body.system ?? '',
    counterpart: body.counterpart ?? '',
    causes: (body.causes ?? []).map((cause) => ({ ...cause })),
    questionList: body.questionList ? structuredClone(body.questionList) : null,
    findings: body.findings.map((finding) => ({
      ...finding,
      causeIds: [...(finding.causeIds ?? [])],
      questionId: finding.questionId ?? '',
    })),
    actions: body.actions.map((action) => ({
      ...action,
      findingId: action.findingId ?? '',
      causeId: action.causeId ?? '',
      checkBy: action.checkBy ?? '',
      checkOwnerId: action.checkOwnerId ?? '',
      followsActionId: action.followsActionId ?? '',
    })),
  };
}

/** The type's own fields the form asks for, in the order it shows them. */
export function assuranceFieldsAsked(type: AssuranceType): { field: AssuranceTypeField; required: boolean }[] {
  const fields = assuranceTypes[type].fields;
  return (Object.keys(fields) as AssuranceTypeField[]).map((field) => ({
    field,
    required: fields[field] === 'required',
  }));
}

/** The next free id for a new cause (C), finding (F) or action (A): one more than the highest number used. */
export function nextItemId(prefix: 'C' | 'F' | 'A', items: { id: string }[]): string {
  const used = items.flatMap((item) => {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(item.id);
    return match ? [Number(match[1])] : [];
  });
  return `${prefix}${Math.max(0, ...used) + 1}`;
}

const blank = (value: string) => !value.trim();

/**
 * The title and body to record, and what is wrong with them. A cause, finding or action left blank is dropped, and so
 * is a mention of a dropped cause; a field the chosen type does not ask for is left out, causes among them, so
 * changing the type never sends one. `today` is the organization's day.
 */
export function assuranceDraft(
  state: AssuranceFormState,
  today: string,
): { title: string; body: AssuranceBody; problems: string[] } {
  const problems: string[] = [];
  const title = state.title.trim();
  if (!title) problems.push('Give the record a title.');
  if (!state.performedOn) problems.push('Give the date it was performed.');
  if (blank(state.scope)) problems.push('Say what it covered.');
  if (blank(state.examined)) problems.push('Say what it looked at.');
  const causes = assuranceTypeListsCauses(state.assuranceType)
    ? state.causes
        .filter((cause) => !blank(cause.statement))
        .map((cause) => ({ id: cause.id.trim(), kind: cause.kind, statement: cause.statement.trim() }))
    : [];
  const held = new Set(causes.map((cause) => cause.id));
  const questionList =
    state.questionList && assuranceTypeTakesQuestionList(state.assuranceType)
      ? trimmedQuestionList(state.questionList)
      : undefined;
  const findings = state.findings
    .filter((finding) => !blank(finding.text))
    .map((finding) => {
      const causeIds = finding.causeIds.filter((id) => held.has(id));
      return {
        id: finding.id.trim(),
        text: finding.text.trim(),
        ...(causeIds.length ? { causeIds } : {}),
        ...(questionList && finding.questionId ? { questionId: finding.questionId } : {}),
      };
    });
  const actions = state.actions
    .filter((action) => !blank(action.what) || action.dueOn)
    .map((action) => ({
      id: action.id.trim(),
      what: action.what.trim(),
      ownerId: action.ownerId,
      dueOn: action.dueOn,
      ...(action.findingId ? { findingId: action.findingId } : {}),
      ...(held.has(action.causeId) ? { causeId: action.causeId } : {}),
      ...(action.checkBy ? { checkBy: action.checkBy } : {}),
      ...(action.checkOwnerId && action.checkOwnerId !== action.ownerId ? { checkOwnerId: action.checkOwnerId } : {}),
      ...(action.followsActionId ? { followsActionId: action.followsActionId } : {}),
    }));
  for (const action of actions) {
    if (!action.what) problems.push(`Say what action ${action.id} is to do.`);
    if (!action.ownerId) problems.push(`Choose who owns action ${action.id}.`);
    if (!action.dueOn) problems.push(`Give action ${action.id} a due date.`);
  }
  const asked = new Map(assuranceFieldsAsked(state.assuranceType).map((entry) => [entry.field, entry.required]));
  const own = (field: AssuranceTypeField): string | undefined => {
    const value = state[field].trim();
    return asked.has(field) && value ? value : undefined;
  };
  const optional = <K extends AssuranceTypeField>(field: K) => {
    const value = own(field);
    return value === undefined ? {} : { [field]: value };
  };
  const body: AssuranceBody = {
    assuranceType: state.assuranceType,
    performedOn: state.performedOn,
    ...(state.completedOn ? { completedOn: state.completedOn } : {}),
    scope: state.scope.trim(),
    examined: state.examined.trim(),
    ...(causes.length ? { causes } : {}),
    ...(questionList ? { questionList } : {}),
    findings,
    actions,
    ...optional('occurredOn'),
    ...optional('fromReport'),
    ...optional('system'),
    ...optional('counterpart'),
  };
  // Shape problems above are said first; the shared check adds what only the whole body shows.
  const shared = state.performedOn && actions.every((action) => action.dueOn) ? assuranceBodyProblems(body, today) : [];
  return { title, body, problems: [...new Set([...problems, ...shared])] };
}

/** The list as it is recorded: each note trimmed, and a blank note or an answer not yet given left out. */
function trimmedQuestionList(list: AssuranceQuestionList): AssuranceQuestionList {
  return {
    ...list,
    sections: list.sections.map((section) => ({
      ...section,
      questions: section.questions.map(({ answer, note, ...question }) => ({
        ...question,
        ...(answer ? { answer } : {}),
        ...(note?.trim() ? { note: note.trim() } : {}),
      })),
    })),
  };
}

/** The form's list with one question's answer or note changed. An answer of '' takes the answer away. */
export function withQuestionAnswer(
  list: AssuranceQuestionList,
  questionId: string,
  change: { answer?: AssuranceAnswer | ''; note?: string },
): AssuranceQuestionList {
  return {
    ...list,
    sections: list.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) => {
        if (question.id !== questionId) return question;
        const { answer, note, ...rest } = question;
        const nextAnswer = change.answer === undefined ? answer : change.answer || undefined;
        const nextNote = change.note === undefined ? note : change.note;
        return { ...rest, ...(nextAnswer ? { answer: nextAnswer } : {}), ...(nextNote ? { note: nextNote } : {}) };
      }),
    })),
  };
}

/** For each question of a later audit: its answer last time and this time. A question the earlier list lacked has none. */
export function answersCompared(
  body: AssuranceBody,
  earlier: Record<string, AssuranceAnswer | null>,
): {
  id: string;
  text: string;
  section: string;
  before: AssuranceAnswer | null | undefined;
  now: AssuranceAnswer | null;
}[] {
  return (body.questionList?.sections ?? []).flatMap((section) =>
    section.questions.map((question) => ({
      id: question.id,
      text: question.text,
      section: section.title,
      before: earlier[question.id],
      now: question.answer ?? null,
    })),
  );
}
