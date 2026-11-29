import type { OfferedQuestion } from '@ledger/contracts';
import { REPORT_FORM_LIMITS } from '@ledger/contracts';
import type { QuestionValues } from './report-questions.js';

/**
 * The organization's own questions on a report form. Every one is optional: a choice starts on "No answer" and a text
 * may be left empty. The form says who reads the answers.
 */
export function QuestionFields({
  questions,
  values,
  onChange,
  idPrefix,
  readers = 'The people cleared to read safety reports read your answers.',
}: {
  questions: readonly OfferedQuestion[];
  values: QuestionValues;
  onChange: (values: QuestionValues) => void;
  idPrefix: string;
  readers?: string;
}) {
  if (!questions.length) return null;
  const set = (id: string) => (event: { target: { value: string } }) =>
    onChange({ ...values, [id]: event.target.value });
  return (
    <fieldset className="sms-new-hazards" data-testid="report-questions">
      <legend>Your organization’s questions (all optional)</legend>
      {questions.map((question) => {
        const id = `${idPrefix}-question-${question.id}`;
        return (
          <div key={question.id}>
            <label htmlFor={id}>{question.label} (optional)</label>
            {question.kind === 'choice' ? (
              <select id={id} value={values[question.id] ?? ''} onChange={set(question.id)}>
                <option value="">No answer</option>
                {question.choices.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={id}
                value={values[question.id] ?? ''}
                onChange={set(question.id)}
                maxLength={REPORT_FORM_LIMITS.text}
              />
            )}
            {question.help && <p className="safety-form-note">{question.help}</p>}
          </div>
        );
      })}
      <p className="safety-form-note">You may leave any of them unanswered. {readers}</p>
    </fieldset>
  );
}
