import type { OfferedQuestion, ReportFormQuestions, SubmittedAnswer } from '@ledger/contracts';

// The organization's own questions on the two report forms (docs/design/report-classification.md). The signed-in form
// reads them from the page's memory, where they were put once after sign-in; they are never kept in storage.

/** What a person chose or typed, by question id: a choice's id, or a text. Empty or absent is no answer. */
export type QuestionValues = Record<string, string>;

/** No questions: what a form shows when the organization asks none, or when they could not be read. */
export const noQuestions = (): ReportFormQuestions => ({ questions: [], questionsDigest: '' });

/** The answers to send: one for each question answered, of the questions shown. An unanswered question sends nothing. */
export function answersOf(questions: readonly OfferedQuestion[], values: QuestionValues): SubmittedAnswer[] {
  return questions.flatMap((question): SubmittedAnswer[] => {
    const value = (values[question.id] ?? '').trim();
    if (!value) return [];
    if (question.kind === 'text') return [{ questionId: question.id, text: value }];
    return question.choices.some((choice) => choice.id === value) ? [{ questionId: question.id, choice: value }] : [];
  });
}

/** What a report sends of its answers: nothing at all when no question is answered, so it is the report it always was. */
export function answeredFields(
  form: ReportFormQuestions,
  values: QuestionValues,
): { answers?: SubmittedAnswer[]; questionsDigest?: string } {
  const answers = answersOf(form.questions, values);
  return answers.length ? { answers, questionsDigest: form.questionsDigest } : {};
}

/** The values that still answer a question now shown, when a kept report is corrected after the form changed. */
export function valuesFor(questions: readonly OfferedQuestion[], values: QuestionValues | undefined): QuestionValues {
  return Object.fromEntries(
    answersOf(questions, values ?? {}).map((answer) => [
      answer.questionId,
      'choice' in answer ? answer.choice : answer.text,
    ]),
  );
}

export const anyAnswered = (values: QuestionValues | undefined): boolean =>
  Object.values(values ?? {}).some((value) => value.trim());
