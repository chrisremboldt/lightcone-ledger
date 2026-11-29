import { describe, expect, it } from 'vitest';
import {
  assuranceBodyProblems,
  assuranceQuestions,
  assuranceSigningProblems,
  assuranceTypeTakesQuestionList,
  assuranceTypeValues,
  questionListForRecord,
  questionListOfRecord,
  questionListProblems,
  questionsNotLookedAt,
  type AssuranceBody,
  type OrganizationQuestionList,
  type QuestionList,
} from '../../packages/contracts/src/index.js';
import { declaredQuestionListsProblem } from '../../packages/domain/src/question-lists.js';
import { canonicalDigest } from '../../packages/integrity/src/index.js';
import {
  buildPackFile,
  buildPackFolder,
  PackFileError,
  verifiedPackFile,
} from '../../packages/standard-packs/src/index.js';
import {
  answersCompared,
  assuranceDraft,
  assuranceFormFrom,
  withQuestionAnswer,
} from '../../apps/web/src/assurance-form.js';

// An audit run from a question list (docs/design/audit-question-lists.md).
const today = '2026-11-22';
const example = new URL('../../examples/audit-question-list/', import.meta.url).pathname;
const list: QuestionList = {
  id: 'example-ridge-audits.operations-audit',
  version: 1,
  title: 'Operations audit question list (an invented example)',
  sections: [
    {
      id: 'S1',
      title: 'Before the flight',
      questions: [
        { id: 'Q1', text: 'Was a preflight checklist completed?', reference: 'Operations Manual 4.2' },
        { id: 'Q2', text: 'Did each flight have a risk assessment?' },
      ],
    },
    { id: 'S2', title: 'Batteries', questions: [{ id: 'Q3', text: 'Is every battery in the battery log?' }] },
  ],
};
const offered: OrganizationQuestionList = {
  ...list,
  digest: canonicalDigest(list),
  pack: { id: 'example-ridge-audits', version: 1, title: 'Example Ridge Survey internal audit question list' },
};
const audit = (extra: Partial<AssuranceBody> = {}): AssuranceBody => ({
  assuranceType: 'audit',
  performedOn: '2026-11-20',
  scope: 'The survey operation.',
  examined: 'Ten flight records and the battery log.',
  questionList: questionListForRecord(offered),
  findings: [],
  actions: [],
  ...extra,
});

describe('a question list a pack declares', () => {
  it('is read from the file the example pack names, and enters the pack’s digest with its own', () => {
    const { file } = buildPackFolder(example);
    expect(file.rules).toEqual([]);
    expect(file.questionLists!.map((entry) => [entry.id, entry.version, entry.title])).toEqual([
      ['example-ridge-audits.operations-audit', 1, 'Operations audit question list (an invented example)'],
    ]);
    const { version } = verifiedPackFile(file);
    expect(version.questionLists![0]!.digest).toBe(canonicalDigest(file.questionLists![0]));
    // The list is part of what the pack's digest binds: a word changed is another pack.
    const reworded = structuredClone(file);
    reworded.questionLists![0]!.sections[0]!.questions[0]!.text = 'Was a checklist completed?';
    expect(() => verifiedPackFile(reworded)).toThrow(/digest/);
  });

  it('is written by hand in the description as well, and is refused when ids repeat or leave the pack’s', () => {
    const description = (lists: unknown[]) => ({
      pack: { id: 'example-ridge-audits', version: 1, title: 'Example lists (invented)' },
      source: { kind: 'procedure', reference: 'Operations Manual (invented), section 9' },
      questionLists: lists,
    });
    const built = buildPackFile(description([list]), 'The safety manager audits the operation twice a year.');
    expect(built.file.questionLists).toEqual([list]);
    expect(questionListProblems('example-ridge-audits', list)).toEqual([]);
    const twice = structuredClone(list);
    twice.sections[1]!.questions[0]!.id = 'Q1';
    twice.sections[1]!.id = 'S1';
    expect(questionListProblems('other-pack', twice)).toEqual([
      'Question list example-ridge-audits.operations-audit does not start with its pack id other-pack and a dot.',
      'Question list example-ridge-audits.operations-audit has two sections numbered S1.',
      'Question list example-ridge-audits.operations-audit has two questions numbered Q1.',
    ]);
    expect(() => buildPackFile(description([twice]), 'Text.')).toThrow(PackFileError);
    expect(() => buildPackFile(description([{ ...list, answers: [] }]), 'Text.')).toThrow(
      /questionLists item 1 .*additional properties \(answers\)/,
    );
    expect(() => buildPackFile(description([]), 'Text.')).toThrow(/makes no rules and declares no record types/);
  });

  it('keeps one content for a version across the versions of its pack', () => {
    const version = (packVersion: number, entry: QuestionList) =>
      ({ version: packVersion, questionLists: [{ ...entry, digest: canonicalDigest(entry) }] }) as never;
    const reworded = { ...list, title: 'Another title' };
    expect(declaredQuestionListsProblem([version(1, list), version(2, list)])).toBeUndefined();
    expect(declaredQuestionListsProblem([version(1, list), version(2, { ...reworded, version: 2 })])).toBeUndefined();
    expect(declaredQuestionListsProblem([version(1, list), version(2, reworded)])).toBe(
      'Question list example-ridge-audits.operations-audit version 1 is declared differently by pack versions 1 and 2. Any change to a list, even to a word, is a new version of the list.',
    );
  });
});

describe('an audit run from a list', () => {
  it('is offered to an audit and to an evaluation of the safety program, and to no other type', () => {
    expect(assuranceTypeValues.filter((type) => assuranceTypeTakesQuestionList(type))).toEqual([
      'audit',
      'program_evaluation',
    ]);
    expect(assuranceBodyProblems(audit(), today)).toEqual([]);
    expect(assuranceBodyProblems({ ...audit(), assuranceType: 'management_review' }, today)).toEqual([
      'A review of safety performance by the accountable executive is not run from a question list.',
    ]);
  });

  it('carries the list whole, so its digest can be taken again from the record alone', () => {
    const carried = questionListForRecord(offered);
    expect(carried.pack).toEqual({ id: 'example-ridge-audits', version: 1 });
    const answered = withQuestionAnswer(carried, 'Q1', { answer: 'nothing_found', note: 'Ten read.' });
    expect(canonicalDigest(questionListOfRecord(answered))).toBe(offered.digest);
    expect(assuranceQuestions({ questionList: answered })[0]).toEqual({
      id: 'Q1',
      text: 'Was a preflight checklist completed?',
      reference: 'Operations Manual 4.2',
      answer: 'nothing_found',
      note: 'Ten read.',
      section: 'Before the flight',
    });
  });

  it('may be saved part way, and says what stands before its signature', () => {
    let carried = questionListForRecord(offered);
    expect(assuranceBodyProblems(audit({ questionList: carried }), today)).toEqual([]);
    expect(assuranceSigningProblems(audit({ questionList: carried }))).toEqual([
      'Questions Q1, Q2, Q3 have no answer. Answer each; one not looked at is answered so.',
    ]);
    carried = withQuestionAnswer(carried, 'Q1', { answer: 'nothing_found' });
    carried = withQuestionAnswer(carried, 'Q2', {
      answer: 'not_looked_at',
      note: 'The records were at the other site.',
    });
    carried = withQuestionAnswer(carried, 'Q3', { answer: 'something_found' });
    expect(assuranceSigningProblems(audit({ questionList: carried }))).toEqual([
      'Question Q3 says something was found. Record the finding and link it to the question.',
    ]);
    const complete = audit({
      questionList: carried,
      findings: [
        { id: 'F1', text: 'Two batteries are not in the log.', questionId: 'Q3' },
        { id: 'F2', text: 'A finding from no question.' },
      ],
    });
    expect(assuranceSigningProblems(complete)).toEqual([]);
    expect(questionsNotLookedAt(complete).map((question) => [question.id, question.note])).toEqual([
      ['Q2', 'The records were at the other site.'],
    ]);
    // An audit without a list has nothing standing before its signature and nothing "not looked at".
    const { questionList, ...plain } = complete;
    void questionList;
    expect(assuranceSigningProblems({ ...plain, findings: [] })).toEqual([]);
    expect(questionsNotLookedAt(plain)).toEqual([]);
  });

  it('refuses a finding from a question the list does not hold, or from a question when there is no list', () => {
    expect(
      assuranceBodyProblems(audit({ findings: [{ id: 'F1', text: 'A finding.', questionId: 'Q9' }] }), today),
    ).toEqual(['Finding F1 comes from question Q9, which the list does not hold.']);
    const { questionList, ...plain } = audit({ findings: [{ id: 'F1', text: 'A finding.', questionId: 'Q1' }] });
    void questionList;
    expect(assuranceBodyProblems(plain, today)).toEqual([
      'Finding F1 names question Q1, and this record was not run from a list.',
    ]);
  });

  it('is built by the form: an answer taken away, a blank note dropped, and the list left out of another type', () => {
    let carried = withQuestionAnswer(questionListForRecord(offered), 'Q1', { answer: 'nothing_found', note: '  ' });
    carried = withQuestionAnswer(carried, 'Q2', { answer: 'does_not_apply' });
    carried = withQuestionAnswer(carried, 'Q2', { answer: '' });
    const state = assuranceFormFrom(
      'Operations audit',
      audit({ questionList: carried, findings: [{ id: 'F1', text: 'A finding.', questionId: 'Q1' }] }),
    );
    const draft = assuranceDraft(state, today);
    expect(draft.problems).toEqual([]);
    expect(assuranceQuestions(draft.body).map(({ id, answer, note }) => [id, answer, note])).toEqual([
      ['Q1', 'nothing_found', undefined],
      ['Q2', undefined, undefined],
      ['Q3', undefined, undefined],
    ]);
    expect(draft.body.findings).toEqual([{ id: 'F1', text: 'A finding.', questionId: 'Q1' }]);
    const review = assuranceDraft({ ...state, assuranceType: 'management_review' }, today);
    expect(review.problems).toEqual([]);
    expect(review.body).not.toHaveProperty('questionList');
    expect(review.body.findings).toEqual([{ id: 'F1', text: 'A finding.' }]);
  });

  it('is compared with an earlier one question by question; a question the earlier list lacked was not asked', () => {
    let carried = withQuestionAnswer(questionListForRecord(offered), 'Q1', { answer: 'nothing_found' });
    carried = withQuestionAnswer(carried, 'Q2', { answer: 'something_found' });
    const rows = answersCompared(audit({ questionList: carried }), { Q1: 'nothing_found', Q2: 'not_looked_at' });
    expect(rows.map((row) => [row.id, row.before, row.now])).toEqual([
      ['Q1', 'nothing_found', 'nothing_found'],
      ['Q2', 'not_looked_at', 'something_found'],
      ['Q3', undefined, null],
    ]);
  });
});
