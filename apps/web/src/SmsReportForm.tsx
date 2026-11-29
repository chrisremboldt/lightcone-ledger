import { useEffect, useState, type FormEvent } from 'react';
import type { LedgerClient } from '@ledger/contracts/client';
import type {
  Principal,
  ReportClassification,
  ReportClassifiedResponse,
  ReportFormBody,
  ReportFormInForceResponse,
  ReportFormQuestion,
  SmsHomeResponse,
  SmsRecordDetailResponse,
} from '@ledger/contracts';
import {
  offeredClassifications,
  REPORT_FORM_ADOPTION_NOTICE,
  REPORT_FORM_LIMITS,
  reportFormProblems,
} from '@ledger/contracts';
import { Badge, Button, Notice } from '@ledger/ui';
import { documentTime } from './sms-document-dates.js';
import { plainError } from './sms-labels.js';
import { readingNeeds } from './report-periods.js';
import { FailureNotice, useCommand } from './SmsForms.js';
import { PlaceLink } from './TopBar.js';

// An organization's report form: its own classifications for safety reports and the questions its report forms ask,
// drafted by whoever configures safety records and adopted by signature (docs/design/report-classification.md).
// Classifying a report, and its classification history, are shown only beside the report's protected content.

type Classification = ReportFormBody['classifications'][number];
type Choice = { id: string; label: string; retired?: true };

const SLUG = /^[a-z][a-z0-9_]{0,39}$/;
export const blankReportForm = (): ReportFormBody => ({ classifications: [], questions: [] });

/** The report form in force and the organization's report form records, read once for a screen. */
export function useReportForm(client: LedgerClient): {
  shown: ReportFormInForceResponse | null;
  failure: string | null;
} {
  const [shown, setShown] = useState<ReportFormInForceResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    client
      .request<ReportFormInForceResponse>('/v1/sms/report-form')
      .then(setShown, (error: unknown) => setFailure(plainError(error).message));
    // The client is fixed for the screen's life.
  }, []);
  return { shown, failure };
}

/** A draft as the API takes it: words trimmed, empty optional words left out. */
export function trimmedReportForm(form: ReportFormBody): ReportFormBody {
  const optional = <K extends string>(key: K, value: string | undefined) =>
    value?.trim() ? ({ [key]: value.trim() } as Record<K, string>) : {};
  const retired = (value: true | undefined) => (value ? { retired: true as const } : {});
  return {
    classifications: form.classifications.map((entry) => ({
      id: entry.id.trim(),
      label: entry.label.trim(),
      ...optional('meaning', entry.meaning),
      ...retired(entry.retired),
    })),
    questions: form.questions.map((question): ReportFormQuestion => {
      const shared = {
        id: question.id.trim(),
        label: question.label.trim(),
        ...optional('help', question.help),
        ...retired(question.retired),
      };
      return question.kind === 'choice'
        ? {
            ...shared,
            kind: 'choice',
            choices: question.choices.map((choice) => ({
              id: choice.id.trim(),
              label: choice.label.trim(),
              ...retired(choice.retired),
            })),
          }
        : { ...shared, kind: 'text' };
    }),
  };
}

/** What stops a draft being saved, in plain words: what the schema bounds and what it cannot say. */
export function reportFormDraftProblems(draft: ReportFormBody): string[] {
  const form = trimmedReportForm(draft);
  const problems: string[] = [];
  const idProblem = (what: string, id: string) => {
    if (!SLUG.test(id))
      problems.push(
        `${what} needs an id of its own: a lowercase letter, then lowercase letters, digits and _, up to 40 characters.`,
      );
  };
  form.classifications.forEach((entry, at) => {
    idProblem(`Classification ${at + 1}`, entry.id);
    if (!entry.label) problems.push(`Classification ${at + 1} needs a label.`);
  });
  form.questions.forEach((question, at) => {
    idProblem(`Question ${at + 1}`, question.id);
    if (!question.label) problems.push(`Question ${at + 1} needs its words.`);
    if (question.kind !== 'choice') return;
    if (question.choices.length < 2) problems.push(`Question ${at + 1} needs at least two choices.`);
    question.choices.forEach((choice, position) => {
      idProblem(`Choice ${position + 1} of question ${at + 1}`, choice.id);
      if (!choice.label) problems.push(`Choice ${position + 1} of question ${at + 1} needs a label.`);
    });
  });
  if (form.classifications.length > REPORT_FORM_LIMITS.classifications)
    problems.push(`A report form lists at most ${REPORT_FORM_LIMITS.classifications} classifications.`);
  if (form.questions.length > REPORT_FORM_LIMITS.questions)
    problems.push(`A report form asks at most ${REPORT_FORM_LIMITS.questions} questions.`);
  return problems.length ? problems : reportFormProblems(form);
}

function Retire({ retired, onChange, what }: { retired?: true; onChange: (retired: boolean) => void; what: string }) {
  return (
    <label className="safety-report-named">
      <input
        type="checkbox"
        checked={Boolean(retired)}
        onChange={(event) => onChange(event.target.checked)}
        aria-label={`Retire ${what}`}
      />
      Retired
    </label>
  );
}

/**
 * Drafts a report form, or a new version of one. Saving records a draft; it is in force only once a person with
 * adoption authority signs it.
 */
export function ReportFormEditor({
  client,
  principal,
  start,
  revising,
  onRecorded,
  onCancel,
}: {
  client: LedgerClient;
  principal: Principal;
  start?: ReportFormBody;
  revising?: SmsRecordDetailResponse;
  onRecorded: (id: string) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<ReportFormBody>(() => structuredClone(start ?? blankReportForm()));
  const [title, setTitle] = useState(revising?.record.title ?? 'Safety report form');
  const [tried, setTried] = useState(false);
  const command = useCommand(client);
  const problems = reportFormDraftProblems(draft);
  const classification = (at: number, change: Partial<Classification> & { retiredNow?: boolean }) =>
    setDraft((form) => ({
      ...form,
      classifications: form.classifications.map((entry, position) => {
        if (position !== at) return entry;
        const { retiredNow, ...words } = change;
        const { retired: _was, ...kept } = { ...entry, ...words };
        return (retiredNow ?? Boolean(entry.retired)) ? { ...kept, retired: true as const } : kept;
      }),
    }));
  const question = (at: number, change: (question: ReportFormQuestion) => ReportFormQuestion) =>
    setDraft((form) => ({
      ...form,
      questions: form.questions.map((entry, position) => (position === at ? change(entry) : entry)),
    }));
  const flagged = <T extends { retired?: true }>(entry: T, retiredNow: boolean): T => {
    const { retired: _was, ...kept } = entry;
    return (retiredNow ? { ...kept, retired: true } : kept) as T;
  };
  const choice = (at: number, position: number, change: (choice: Choice) => Choice) =>
    question(at, (entry) =>
      entry.kind === 'choice'
        ? { ...entry, choices: entry.choices.map((held, index) => (index === position ? change(held) : held)) }
        : entry,
    );
  async function save(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (problems.length || !title.trim()) return;
    const record = {
      kind: 'report_form' as const,
      schema: 'sms.report-form.1' as const,
      title: title.trim(),
      ownerId: revising?.record.owner.id ?? principal.id,
      body: trimmedReportForm(draft),
    };
    const result = await command.submit(
      revising
        ? {
            kind: 'sms.record.revise',
            recordId: revising.record.id,
            expectedRevision: revising.basis.revision,
            record,
          }
        : { kind: 'sms.record.open', record },
    );
    const id = revising?.record.id ?? result?.command.subject?.id;
    if (result && id) onRecorded(id);
  }
  return (
    <form
      className="action-form safety-form"
      onSubmit={(event) => void save(event)}
      aria-label={revising ? 'Revise the report form' : 'Draft a report form'}
      noValidate
    >
      <h3>{revising ? 'Revise the report form' : 'Draft a report form'}</h3>
      <p className="safety-form-note">
        {revising
          ? `Saving records version ${revising.record.versionNumber + 1} as a draft. The version in force stays in force until a person with adoption authority signs this one.`
          : 'Your own classifications for safety reports and the questions your report forms ask. Ledger ships no list. It is in force only once a person with adoption authority signs it.'}
      </p>
      <Notice title="Who sees the questions">{REPORT_FORM_ADOPTION_NOTICE}</Notice>
      <label htmlFor="report-form-title">Title</label>
      <input id="report-form-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} />
      <fieldset className="sms-new-hazards">
        <legend>Classifications</legend>
        <p className="safety-form-note">
          What a person cleared to read reports marks a report with, so that reports of one kind can be counted. Up to{' '}
          {REPORT_FORM_LIMITS.classifications}. An id is yours and is never removed from a later version: retire it, and
          reports keep it.
        </p>
        {draft.classifications.map((entry, at) => (
          <div key={at} className="safety-form-grid" data-testid="report-form-classification">
            <label>
              Id
              <input
                value={entry.id}
                onChange={(event) => classification(at, { id: event.target.value })}
                maxLength={40}
                aria-label={`Id of classification ${at + 1}`}
              />
            </label>
            <label>
              Label
              <input
                value={entry.label}
                onChange={(event) => classification(at, { label: event.target.value })}
                maxLength={80}
                aria-label={`Label of classification ${at + 1}`}
              />
            </label>
            <label>
              What you mean by it (optional)
              <input
                value={entry.meaning ?? ''}
                onChange={(event) => classification(at, { meaning: event.target.value })}
                maxLength={300}
                aria-label={`Meaning of classification ${at + 1}`}
              />
            </label>
            <Retire
              retired={entry.retired}
              what={`classification ${at + 1}`}
              onChange={(retiredNow) => classification(at, { retiredNow })}
            />
            <Button
              type="button"
              kind="quiet"
              onClick={() =>
                setDraft((form) => ({
                  ...form,
                  classifications: form.classifications.filter((_entry, position) => position !== at),
                }))
              }
            >
              Remove classification {at + 1}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          disabled={draft.classifications.length >= REPORT_FORM_LIMITS.classifications}
          onClick={() =>
            setDraft((form) => ({ ...form, classifications: [...form.classifications, { id: '', label: '' }] }))
          }
        >
          Add a classification
        </Button>
      </fieldset>
      <fieldset className="sms-new-hazards">
        <legend>Questions</legend>
        <p className="safety-form-note">
          Shown on both report forms, to anyone who opens a reporting link too. Up to {REPORT_FORM_LIMITS.questions}:
          the form is filled on a phone, by someone who was not asked to. Every question is optional.
        </p>
        {draft.questions.map((entry, at) => (
          <div key={at} data-testid="report-form-question">
            <div className="safety-form-grid">
              <label>
                Id
                <input
                  value={entry.id}
                  onChange={(event) => question(at, (held) => ({ ...held, id: event.target.value }))}
                  maxLength={40}
                  aria-label={`Id of question ${at + 1}`}
                />
              </label>
              <label>
                The question
                <input
                  value={entry.label}
                  onChange={(event) => question(at, (held) => ({ ...held, label: event.target.value }))}
                  maxLength={200}
                  aria-label={`Words of question ${at + 1}`}
                />
              </label>
              <label>
                Help under it (optional)
                <input
                  value={entry.help ?? ''}
                  onChange={(event) => question(at, (held) => ({ ...held, help: event.target.value }))}
                  maxLength={300}
                  aria-label={`Help of question ${at + 1}`}
                />
              </label>
              <label>
                Answered by
                <select
                  value={entry.kind}
                  aria-label={`Kind of question ${at + 1}`}
                  onChange={(event) =>
                    question(at, (held): ReportFormQuestion => {
                      const { id, label, help, retired } = held;
                      const shared = { id, label, ...(help ? { help } : {}), ...(retired ? { retired } : {}) };
                      return event.target.value === 'choice'
                        ? {
                            ...shared,
                            kind: 'choice',
                            choices: held.kind === 'choice' ? held.choices : [blankChoice(), blankChoice()],
                          }
                        : { ...shared, kind: 'text' };
                    })
                  }
                >
                  <option value="choice">One of a set of answers</option>
                  <option value="text">A short text, up to {REPORT_FORM_LIMITS.text} characters</option>
                </select>
              </label>
              <Retire
                retired={entry.retired}
                what={`question ${at + 1}`}
                onChange={(retiredNow) => question(at, (held) => flagged(held, retiredNow))}
              />
            </div>
            {entry.kind === 'choice' && (
              <>
                {entry.choices.map((held, position) => (
                  <div key={position} className="safety-form-grid">
                    <label>
                      Choice id
                      <input
                        value={held.id}
                        onChange={(event) => choice(at, position, (was) => ({ ...was, id: event.target.value }))}
                        maxLength={40}
                        aria-label={`Id of choice ${position + 1} of question ${at + 1}`}
                      />
                    </label>
                    <label>
                      Choice label
                      <input
                        value={held.label}
                        onChange={(event) => choice(at, position, (was) => ({ ...was, label: event.target.value }))}
                        maxLength={80}
                        aria-label={`Label of choice ${position + 1} of question ${at + 1}`}
                      />
                    </label>
                    <Retire
                      retired={held.retired}
                      what={`choice ${position + 1} of question ${at + 1}`}
                      onChange={(retiredNow) => choice(at, position, (was) => flagged(was, retiredNow))}
                    />
                  </div>
                ))}
                <Button
                  type="button"
                  kind="quiet"
                  disabled={entry.choices.length >= REPORT_FORM_LIMITS.choices}
                  onClick={() =>
                    question(at, (was) =>
                      was.kind === 'choice' ? { ...was, choices: [...was.choices, blankChoice()] } : was,
                    )
                  }
                >
                  Add a choice to question {at + 1}
                </Button>
              </>
            )}
            <Button
              type="button"
              kind="quiet"
              onClick={() =>
                setDraft((form) => ({
                  ...form,
                  questions: form.questions.filter((_entry, position) => position !== at),
                }))
              }
            >
              Remove question {at + 1}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          disabled={draft.questions.length >= REPORT_FORM_LIMITS.questions}
          onClick={() =>
            setDraft((form) => ({
              ...form,
              questions: [
                ...form.questions,
                { id: '', label: '', kind: 'choice', choices: [blankChoice(), blankChoice()] },
              ],
            }))
          }
        >
          Add a question
        </Button>
      </fieldset>
      {tried && (problems.length > 0 || !title.trim()) && (
        <Notice tone="alert" title="The form cannot be saved yet">
          <ul>
            {!title.trim() && <li>Give the form a title.</li>}
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      )}
      <FailureNotice failure={command.failure} />
      <div className="safety-report-actions">
        <Button kind="primary" type="submit" disabled={command.pending}>
          {command.pending ? 'Saving…' : revising ? 'Save as a new draft version' : 'Save as a draft'}
        </Button>
        {onCancel && (
          <Button type="button" onClick={onCancel} disabled={command.pending}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

const blankChoice = (): Choice => ({ id: '', label: '' });

function FormLists({ form }: { form: ReportFormBody }) {
  const state = (retired?: true) => (retired ? ' · no longer offered' : '');
  return (
    <>
      <h4>Classifications</h4>
      {form.classifications.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="assurance-list" data-testid="report-form-classifications">
          {form.classifications.map((entry) => (
            <li key={entry.id}>
              <strong>{entry.label}</strong> <span className="muted">({entry.id})</span>
              {state(entry.retired)}
              {entry.meaning && <p className="muted">{entry.meaning}</p>}
            </li>
          ))}
        </ul>
      )}
      <h4>Questions on the report forms</h4>
      {form.questions.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="assurance-list" data-testid="report-form-questions">
          {form.questions.map((entry) => (
            <li key={entry.id}>
              <strong>{entry.label}</strong> <span className="muted">({entry.id})</span>
              {state(entry.retired)}
              <p className="muted">
                {entry.kind === 'text'
                  ? `A short text, up to ${REPORT_FORM_LIMITS.text} characters. Optional.`
                  : `One of: ${entry.choices.map((held) => `${held.label}${state(held.retired)}`).join('; ')}. Optional.`}
              </p>
              {entry.help && <p className="muted">{entry.help}</p>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** What a signer of a report form's adoption is shown: every word they sign for, and who will see the questions. */
export function ReportFormStatement({ statement }: { statement: { notice: string } & ReportFormBody }) {
  return (
    <div data-testid="report-form-statement">
      <Notice title="Who sees the questions">{statement.notice}</Notice>
      <FormLists form={statement} />
    </div>
  );
}

/** A report form's page: the version on file, word for word, and each adoption with its signature. */
export function ReportFormSections({ detail }: { detail: SmsRecordDetailResponse }) {
  const form = detail.current.body as unknown as ReportFormBody;
  const adoptions = detail.decisions.filter((decision) => decision.kind === 'report-form.adopt');
  return (
    <>
      <section className="safety-section">
        <h3>
          {detail.record.title} · version {detail.record.versionNumber}
        </h3>
        <p className="muted">
          Your organization’s own classifications for safety reports and the questions its report forms ask. It is
          configuration, not a report: everyone who reads safety records reads it.
        </p>
        <FormLists form={form} />
      </section>
      <section className="safety-section">
        <h3>Adoption</h3>
        {adoptions.length === 0 && <p className="muted">Not adopted yet.</p>}
        {adoptions.map((adoption) => {
          const signature = detail.signatures.find((entry) => entry.decisionId === adoption.id);
          const version = (adoption.outcome as { form: { versionNumber: number } }).form.versionNumber;
          const inForce = adoption === adoptions[0] && detail.record.status === 'adopted';
          return (
            <div key={adoption.id} className="safety-history-entry" data-testid="sms-signature">
              <Badge tone={inForce ? 'planned' : 'neutral'}>
                {inForce ? `Version ${version} adopted` : `Version ${version} · adopted earlier`}
              </Badge>
              <p>{signature?.intent}</p>
              <p className="muted">
                {adoption.actor.name} · {documentTime(adoption.recordedAt)}
              </p>
            </div>
          );
        })}
      </section>
    </>
  );
}

/**
 * The report form on the Safety reports screen, beside the reporting links: the version in force and the way to the
 * record, for the people who configure safety records. With none on file it starts a draft.
 */
export function ReportFormCard({
  client,
  principal,
  shown,
  failure,
  onOpen,
}: {
  client: LedgerClient;
  principal: Principal;
  shown: ReportFormInForceResponse | null;
  failure: string | null;
  onOpen: (id: string) => void;
}) {
  const [drafting, setDrafting] = useState(false);
  const configures = principal.capabilities.includes('sms:configure');
  const record = shown?.records[0];
  return (
    <section className="safety-register-guidance" aria-label="Report form">
      <h3>Report form</h3>
      <p className="rail-muted">
        Your own classifications for reports and the questions both report forms ask. A person with adoption authority
        signs each version.
      </p>
      {failure && (
        <Notice tone="alert" title="The report form could not be read">
          {failure}
        </Notice>
      )}
      {shown && (
        <p data-testid="report-form-in-force">
          {shown.form
            ? `In force: version ${shown.form.versionNumber}, ${shown.form.body.classifications.length} classifications and ${shown.form.body.questions.length} questions, adopted by ${shown.form.adoptedBy.name} on ${documentTime(shown.form.adoptedAt)}.`
            : 'No report form is in force: reports cannot be classified yet, and the report forms ask no questions of your own.'}
        </p>
      )}
      {record && (
        <Button onClick={() => onOpen(record.id)}>
          {record.status === 'draft' ? `Open the draft, version ${record.versionNumber}` : 'Open the report form'}
        </Button>
      )}
      {shown && !record && configures && !drafting && (
        <Button onClick={() => setDrafting(true)}>Draft a report form</Button>
      )}
      {shown && !record && !configures && (
        <p className="rail-muted">A person who may configure safety records drafts it.</p>
      )}
      {drafting && (
        <ReportFormEditor
          client={client}
          principal={principal}
          onRecorded={onOpen}
          onCancel={() => setDrafting(false)}
        />
      )}
    </section>
  );
}

function classificationWords(entry: ReportClassification): string {
  return entry.classifications.length
    ? entry.classifications.map((named) => `${named.label}${named.offered ? '' : ' (no longer offered)'}`).join(', ')
    : 'No classification';
}

/**
 * A report's classification, its history and the form that records another. Shown only with the report's content, to
 * the same reader: each showing is a retained reading. The report itself is never changed by it.
 */
export function ReportClassifications({
  client,
  principal,
  recordId,
  history,
  onRecorded,
}: {
  client: LedgerClient;
  principal: Pick<Principal, 'capabilities'>;
  recordId: string;
  history: ReportClassification[];
  /** Read the report again, which shows the new record. */
  onRecorded: () => void;
}) {
  const [form, setForm] = useState<ReportFormInForceResponse | null>(null);
  const [chosen, setChosen] = useState<string[]>(() => history[0]?.classifications.map((named) => named.id) ?? []);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mayClassify = principal.capabilities.includes('sms:write');
  useEffect(() => {
    if (!mayClassify) return;
    client
      .request<ReportFormInForceResponse>('/v1/sms/report-form')
      .then(setForm, (error: unknown) => setFailure(plainError(error).message));
    // The client is fixed for the screen's life.
  }, []);
  const offered = form?.form ? offeredClassifications(form.form.body) : [];
  // What the form still offers of what the report is marked with; a retired classification cannot be chosen again.
  const picked = chosen.filter((id) => offered.some((entry) => entry.id === id));
  async function record(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    try {
      await client.request<ReportClassifiedResponse>(
        `/v1/sms/records/${encodeURIComponent(recordId)}/classifications`,
        {
          method: 'POST',
          body: JSON.stringify({
            classifications: picked,
            expectedSequence: history.length,
            ...(note.trim() ? { note: note.trim() } : {}),
          }),
        },
        crypto.randomUUID(),
      );
      setNote('');
      onRecorded();
    } catch (error) {
      setFailure(plainError(error).message);
    } finally {
      setPending(false);
    }
  }
  const current = history[0];
  return (
    <section className="safety-section" data-testid="report-classification" aria-label="Classification">
      <div className="safety-section-heading">
        <h3>Classification</h3>
        <span className="muted">Read with the report · this reading is retained</span>
      </div>
      <p data-testid="report-classified-as">
        {current ? classificationWords(current) : 'Not classified yet.'}
        {current && (
          <span className="muted">
            {' '}
            · {current.recordedBy.name}, {documentTime(current.recordedAt)}
          </span>
        )}
      </p>
      {current?.note && <p className="safety-narrative">{current.note}</p>}
      {mayClassify && form && !offered.length && (
        <p className="rail-muted">
          Your organization has not adopted a report form with classifications, so there is nothing to mark this report
          with yet.
        </p>
      )}
      {mayClassify && offered.length > 0 && (
        <form
          className="action-form safety-form"
          aria-label="Classify this report"
          onSubmit={(event) => void record(event)}
        >
          <fieldset className="sms-new-hazards">
            <legend>
              {current ? 'Change the classification' : 'Classify this report'} (up to {REPORT_FORM_LIMITS.perReport})
            </legend>
            {offered.map((entry) => (
              <label key={entry.id} className="safety-report-named">
                <input
                  type="checkbox"
                  checked={picked.includes(entry.id)}
                  disabled={!picked.includes(entry.id) && picked.length >= REPORT_FORM_LIMITS.perReport}
                  onChange={(event) =>
                    setChosen(event.target.checked ? [...picked, entry.id] : picked.filter((id) => id !== entry.id))
                  }
                />
                {entry.label}
                {entry.meaning && <small className="muted"> · {entry.meaning}</small>}
              </label>
            ))}
          </fieldset>
          <label htmlFor="classification-note">Note (optional)</label>
          <input
            id="classification-note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={REPORT_FORM_LIMITS.text}
          />
          <p className="safety-form-note">
            Recorded under your name as a record of its own; the report is not changed. Only people cleared to read
            safety reports see what a report is classified as.
            {current ? ' Ticking none withdraws the classification.' : ''}
          </p>
          <Button kind="primary" type="submit" disabled={pending || (!current && picked.length === 0)}>
            {pending ? 'Recording…' : current ? 'Record the change' : 'Record the classification'}
          </Button>
        </form>
      )}
      {failure && (
        <Notice tone="alert" title="The classification was not recorded">
          {failure}
        </Notice>
      )}
      {history.length > 1 && (
        <details>
          <summary>Earlier classifications of this report</summary>
          <ol className="assurance-list" data-testid="report-classification-history">
            {history.slice(1).map((entry) => (
              <li key={entry.id}>
                {classificationWords(entry)}
                <span className="muted">
                  {' '}
                  · {entry.recordedBy.name}, {documentTime(entry.recordedAt)}
                </span>
                {entry.note && <p className="muted">{entry.note}</p>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

/**
 * The Safety home's part for reports waiting to be classified. A person who reads reports is told how many; anyone
 * else is told the part is not theirs to read, never a number. It never shows a count by classification.
 */
export function ReportsToClassify({ part }: { part: SmsHomeResponse['attention']['reportsToClassify'] | undefined }) {
  // A demonstration recorded before this part existed has none.
  if (!part) return null;
  const heading = (
    <div className="safety-section-heading">
      <h3>Safety reports to classify</h3>
    </div>
  );
  if (!part.readable)
    return (
      <section className="safety-section sms-attention" aria-label="Safety reports to classify">
        {heading}
        <p className="muted" data-testid="reports-to-classify-not-readable">
          Not yours to read. Reading how safety reports are classified needs{' '}
          {readingNeeds[part.capability] ?? part.capability}.
        </p>
      </section>
    );
  if (!part.listInForce) return null;
  return (
    <section className="safety-section sms-attention" aria-label="Safety reports to classify">
      {heading}
      <p data-testid="reports-to-classify">
        {part.unclassified === 0
          ? 'Every safety report is classified.'
          : part.unclassified === 1
            ? '1 safety report is not classified yet.'
            : `${part.unclassified} safety reports are not classified yet.`}{' '}
        <PlaceLink place={{ section: 'safety', view: 'reports' }}>Open the safety reports</PlaceLink>
        {' · '}
        <PlaceLink place={{ section: 'reports', report: 'safety-reports' }}>Reports by classification</PlaceLink>
      </p>
    </section>
  );
}
