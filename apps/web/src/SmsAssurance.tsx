import { useEffect, useState, type FormEvent } from 'react';
import type { LedgerClient } from '@ledger/contracts/client';
import {
  assuranceCauseKindValues,
  assuranceCauseKindWords,
  assuranceAnswerValues,
  assuranceAnswerWords,
  assuranceCheckResultValues,
  assuranceCheckResultWords,
  assuranceQuestions,
  assuranceSigningProblems,
  assuranceTypeListsCauses,
  assuranceTypes,
  assuranceTypeTakesQuestionList,
  assuranceTypeValues,
  questionListForRecord,
  questionsNotLookedAt,
  type AssuranceAnswer,
  type AssuranceBody,
  type AssuranceCheckResult,
  type OrganizationQuestionList,
  type QuestionListsResponse,
  type AssuranceCauseKind,
  type AssuranceItemRef,
  type AssuranceType,
  type AssuranceTypeField,
  type Principal,
  type SmsAssuranceActionView,
  type SmsHomeResponse,
  type SmsLinkedRecord,
  type SmsRecordDetailResponse,
  type SmsRecordSummary,
  type SmsRegisterResponse,
} from '@ledger/contracts';
import { Badge, Button, Notice, Spinner } from '@ledger/ui';
import { ctDay, time, timeZoneLabel } from './format.js';
import {
  assuranceDraft,
  assuranceFieldsAsked,
  answersCompared,
  assuranceFormFrom,
  emptyActionRow,
  emptyAssuranceForm,
  nextItemId,
  withQuestionAnswer,
  type AssuranceFormState,
} from './assurance-form.js';
import { FailureNotice, useCommand } from './SmsForms.js';
import { RecordRow } from './SmsHazards.js';
import { RegisterMore, RegisterTools, useRegisterList } from './SmsRegisterTools.js';
import { narrowed, registerCount, useRegisterQuery } from './sms-register-query.js';

// Safety assurance records (docs/design/assurance-records.md): audits, evaluations, investigations, reviews, change
// assessments and hazard notices, with the actions they set.

export function assuranceTypeLabel(type: AssuranceType): string {
  return assuranceTypes[type].title;
}

const fieldLabels: Record<AssuranceTypeField, string> = {
  occurredOn: 'When the occurrence happened',
  fromReport: 'Safety report it started from (optional)',
  system: 'The system or change described',
  counterpart: 'The other organization',
};

const today = () => ctDay(Date.now());

/** Every safety assurance record, newest first, with the form to record one beside it. */
const assuranceStatuses = [
  { value: 'draft', label: 'Draft, not signed' },
  { value: 'signed', label: 'Signed' },
];
const assuranceTypeChoices = assuranceTypeValues.map((value) => ({ value, label: assuranceTypeLabel(value) }));

export function AssuranceRegister({
  register,
  home,
  principal,
  client,
  reports,
  onOpen,
  onChanged,
}: {
  register: SmsRegisterResponse;
  home: SmsHomeResponse;
  principal: Principal;
  client: LedgerClient;
  reports: SmsRecordSummary[];
  onOpen: (record: Pick<SmsRecordSummary, 'id' | 'kind'>) => void;
  onChanged: () => void;
}) {
  const [recording, setRecording] = useState(false);
  const [query, setQuery] = useRegisterQuery();
  const list = useRegisterList(client, 'assurance', register, query);
  const records = list.records ?? [];
  const mayWrite = principal.capabilities.includes('sms:write');
  return (
    <div className="thread-layout safety-layout">
      <div className="thread-main safety-main">
        <p className="thread-crumbs">Safety / Safety assurance</p>
        <div className="thread-title">
          <h2>Safety assurance</h2>
          <Badge>{list.records ? registerCount(records.length, Boolean(list.more), query) : '…'}</Badge>
        </div>
        <p className="safety-intro">
          Audits, evaluations of the safety program, investigations, reviews of safety performance by the accountable
          executive, assessments of new or changed systems, and hazard notices sent or received. Each says what it
          covered, what it looked at, what it found and the actions it set. A person with the authority to adopt safety
          documentation signs each version; signing sets its actions.
        </p>
        {!recording && (register.records.length > 0 || narrowed(query)) && (
          <RegisterTools
            noun="safety assurance records"
            query={query}
            onQuery={setQuery}
            searchLabel="Title or reference"
            searchHint="Search finds a record by its title or your reference for it."
            statuses={assuranceStatuses}
            types={assuranceTypeChoices}
            orders={['newest', 'oldest', 'owner']}
          />
        )}
        {recording && mayWrite ? (
          <AssuranceForm
            client={client}
            home={home}
            principal={principal}
            reports={reports}
            onRecorded={(id) => {
              setRecording(false);
              onChanged();
              onOpen({ id, kind: 'assurance' });
            }}
            onCancel={() => setRecording(false)}
          />
        ) : !list.records ? (
          <Spinner label="Reading safety assurance records" />
        ) : records.length === 0 && narrowed(query) ? (
          <p className="sms-empty">No safety assurance records match. Try other words, another state or type.</p>
        ) : records.length === 0 ? (
          <div className="safety-empty">
            <h3>No safety assurance record yet</h3>
            <p>Nothing is on file until a person records one and it is signed.</p>
          </div>
        ) : (
          <div className="hazard-register" aria-label="Safety assurance records">
            {records.map((record) => (
              <RecordRow key={record.id} record={record} stage={assuranceStage(record)} onOpen={() => onOpen(record)} />
            ))}
          </div>
        )}
        {!recording && <RegisterMore label="More safety assurance records" list={list} />}
      </div>
      <aside className="rail safety-rail" aria-label="Safety assurance actions">
        <section className="safety-next-action sms-next-step">
          <span className="safety-stage-label">Record</span>
          {mayWrite ? (
            <>
              <p>Record an audit, a review, an investigation or another safety assurance activity.</p>
              <Button kind="next" aria-expanded={recording} onClick={() => setRecording(!recording)}>
                Record a safety assurance record
              </Button>
            </>
          ) : (
            <p className="rail-muted">Recording one needs permission to edit safety records.</p>
          )}
        </section>
      </aside>
    </div>
  );
}

/** How a register row reads: the type, whether it is signed, and its open and overdue actions. */
function assuranceStage(record: SmsRecordSummary): string {
  const assurance = record.assurance;
  const signed = record.status === 'signed' ? 'Signed' : 'Draft, not signed';
  if (!assurance) return signed;
  const actions = assurance.openActions
    ? ` · ${assurance.openActions} open ${assurance.openActions === 1 ? 'action' : 'actions'}${assurance.overdueActions ? `, ${assurance.overdueActions} overdue` : ''}`
    : '';
  return `${assuranceTypeLabel(assurance.assuranceType)} · ${signed}${actions}`;
}

/** Opens a safety assurance record, or records a new version of one. The type selects the fields it asks for. */
export function AssuranceForm({
  client,
  home,
  principal,
  reports = [],
  revising,
  furtherFrom,
  onRecorded,
  onCancel,
}: {
  client: LedgerClient;
  home: SmsHomeResponse;
  principal: Principal;
  reports?: SmsRecordSummary[];
  revising?: SmsRecordDetailResponse;
  /** When revising: an action that did not have its effect, which a new action of this version follows. */
  furtherFrom?: string;
  onRecorded: (id: string) => void;
  onCancel: () => void;
}) {
  const [state, setState] = useState<AssuranceFormState>(() => {
    if (!revising) return emptyAssuranceForm();
    const recorded = assuranceFormFrom(revising.current.title, revising.current.body as AssuranceBody);
    return furtherFrom
      ? { ...recorded, actions: [...recorded.actions, emptyActionRow(nextItemId('A', recorded.actions), furtherFrom)] }
      : recorded;
  });
  const [basis] = useState(revising?.basis);
  const [shown, setShown] = useState(false);
  const command = useCommand(client);
  const draft = assuranceDraft(state, today());
  const owners = home.people.filter((person) => person.writes || person.id === principal.id);
  const set = <K extends keyof AssuranceFormState>(field: K, value: AssuranceFormState[K]) =>
    setState((previous) => ({ ...previous, [field]: value }));
  const text = (field: keyof AssuranceFormState) => (event: { target: { value: string } }) =>
    set(field, event.target.value as never);
  const closed = new Set(
    (revising?.assurance?.actions ?? []).filter((action) => action.state === 'closed').map((action) => action.id),
  );
  const takesList = assuranceTypeTakesQuestionList(state.assuranceType);
  // A record keeps the list it was run from; one is chosen only while the record has none.
  const listFixed = Boolean((revising?.current.body as AssuranceBody | undefined)?.questionList);
  const offered = useQuestionLists(client, takesList && !listFixed);
  const list = takesList ? state.questionList : null;
  const listsCauses = assuranceTypeListsCauses(state.assuranceType);
  const causesNamed = listsCauses ? state.causes.filter((cause) => cause.statement.trim()) : [];

  async function save(event: FormEvent) {
    event.preventDefault();
    setShown(true);
    if (draft.problems.length) return;
    const record = {
      kind: 'assurance' as const,
      schema: 'sms.assurance.1' as const,
      title: draft.title,
      ownerId: revising?.record.owner.id ?? principal.id,
      ...(revising?.current.links.length ? { links: revising.current.links } : {}),
      body: draft.body,
    };
    const result = await command.submit(
      revising && basis
        ? { kind: 'sms.record.revise', recordId: revising.record.id, expectedRevision: basis.revision, record }
        : { kind: 'sms.record.open', record },
    );
    if (result?.command.subject) onRecorded(result.command.subject.id);
  }

  return (
    <form
      className="action-form safety-form assurance-form"
      onSubmit={(event) => void save(event)}
      aria-label={revising ? 'Revise the safety assurance record' : 'Record a safety assurance record'}
    >
      <h3>{revising ? 'Record a new version' : 'Record a safety assurance record'}</h3>
      <label htmlFor="assurance-type">Kind of record</label>
      <select
        id="assurance-type"
        value={state.assuranceType}
        disabled={Boolean(revising)}
        onChange={(event) => set('assuranceType', event.target.value as AssuranceType)}
      >
        {assuranceTypeValues.map((type) => (
          <option key={type} value={type}>
            {assuranceTypeLabel(type)}
          </option>
        ))}
      </select>
      {revising && <p className="safety-form-note">A record keeps the kind it was opened with.</p>}
      <label htmlFor="assurance-title">Title</label>
      <input id="assurance-title" value={state.title} onChange={text('title')} maxLength={200} required />
      <div className="safety-form-grid">
        <label>
          Performed on
          <input type="date" value={state.performedOn} max={today()} onChange={text('performedOn')} required />
        </label>
        <label>
          Completed on (optional)
          <input type="date" value={state.completedOn} max={today()} onChange={text('completedOn')} />
        </label>
      </div>
      {assuranceFieldsAsked(state.assuranceType).map(({ field }) =>
        field === 'occurredOn' ? (
          <label key={field}>
            {fieldLabels[field]}
            <input type="date" value={state.occurredOn} max={today()} onChange={text('occurredOn')} />
          </label>
        ) : field === 'fromReport' ? (
          <label key={field}>
            {fieldLabels[field]}
            <select value={state.fromReport} onChange={text('fromReport')}>
              <option value="">Not from a safety report</option>
              {reports.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.title}
                </option>
              ))}
              {state.fromReport && !reports.some((report) => report.id === state.fromReport) && (
                <option value={state.fromReport}>The linked safety report</option>
              )}
            </select>
            <small className="safety-form-note">
              Linked, never copied: people who cannot read safety reports can still read this record.
            </small>
          </label>
        ) : (
          <label key={field}>
            {fieldLabels[field]}
            <input value={state[field]} onChange={text(field)} maxLength={field === 'counterpart' ? 200 : 2000} />
          </label>
        ),
      )}
      <label htmlFor="assurance-scope">What it covered</label>
      <textarea id="assurance-scope" rows={2} value={state.scope} onChange={text('scope')} required />
      <label htmlFor="assurance-examined">What it looked at</label>
      <textarea id="assurance-examined" rows={3} value={state.examined} onChange={text('examined')} required />

      {listsCauses && (
        <fieldset className="assurance-items">
          <legend>Causes and contributing factors</legend>
          <p className="safety-form-note">
            What your own method found, in your own words. A finding can name the causes behind it and an action the
            cause it addresses. None is allowed.
          </p>
          {state.causes.map((cause, index) => {
            const change = (patch: Partial<typeof cause>) =>
              set(
                'causes',
                state.causes.map((row, at) => (at === index ? { ...row, ...patch } : row)),
              );
            return (
              <div key={cause.id} className="assurance-item">
                <label>
                  Kind of {cause.id}
                  <select
                    value={cause.kind}
                    onChange={(event) => change({ kind: event.target.value as AssuranceCauseKind })}
                  >
                    {assuranceCauseKindValues.map((kind) => (
                      <option key={kind} value={kind}>
                        {assuranceCauseKindWords[kind]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Statement of {cause.id}
                  <textarea
                    rows={2}
                    value={cause.statement}
                    maxLength={2000}
                    onChange={(event) => change({ statement: event.target.value })}
                  />
                </label>
                <Button
                  type="button"
                  kind="quiet"
                  onClick={() =>
                    set(
                      'causes',
                      state.causes.filter((_, at) => at !== index),
                    )
                  }
                >
                  Remove {cause.id}
                </Button>
              </div>
            );
          })}
          <Button
            type="button"
            kind="quiet"
            onClick={() =>
              set('causes', [...state.causes, { id: nextItemId('C', state.causes), kind: 'cause', statement: '' }])
            }
          >
            Add a cause or contributing factor
          </Button>
        </fieldset>
      )}

      {takesList && !listFixed && (
        <label>
          Question list (optional)
          <select
            value={list ? `${list.id}@${list.version}` : ''}
            onChange={(event) => {
              const chosen = (offered ?? []).find((entry) => `${entry.id}@${entry.version}` === event.target.value);
              set('questionList', chosen ? questionListForRecord(chosen) : null);
            }}
          >
            <option value="">No list</option>
            {(offered ?? []).map((entry) => (
              <option key={`${entry.id}@${entry.version}`} value={`${entry.id}@${entry.version}`}>
                {entry.title}, version {entry.version}
              </option>
            ))}
          </select>
          <small className="safety-form-note">
            {offered && offered.length === 0
              ? 'No pack your organization has adopted declares a question list.'
              : 'The record copies the list as it is now and keeps it, whatever becomes of the list.'}
          </small>
        </label>
      )}
      {list && (
        <fieldset className="assurance-items" data-testid="assurance-questions-form">
          <legend>
            Questions of {list.title}, version {list.version}
          </legend>
          <p className="safety-form-note">
            The answers are yours. A draft can be saved part way; every question is answered before it is signed, and
            one you did not look at is answered so.
          </p>
          {list.sections.map((section) => (
            <div key={section.id} className="assurance-question-section">
              <h4>{section.title}</h4>
              {section.questions.map((question) => {
                const linked = state.findings.some((finding) => finding.questionId === question.id);
                return (
                  <div key={question.id} className="assurance-item">
                    <p>
                      <strong>{question.id}</strong> {question.text}
                      {question.reference && <small className="muted"> · {question.reference}</small>}
                    </p>
                    <div className="safety-form-grid">
                      <label>
                        Answer to {question.id}
                        <select
                          value={question.answer ?? ''}
                          onChange={(event) =>
                            set(
                              'questionList',
                              withQuestionAnswer(list, question.id, {
                                answer: event.target.value as AssuranceAnswer | '',
                              }),
                            )
                          }
                        >
                          <option value="">Not answered yet</option>
                          {assuranceAnswerValues.map((answer) => (
                            <option key={answer} value={answer}>
                              {assuranceAnswerWords[answer]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Note on {question.id} (optional)
                        <input
                          value={question.note ?? ''}
                          maxLength={2000}
                          onChange={(event) =>
                            set('questionList', withQuestionAnswer(list, question.id, { note: event.target.value }))
                          }
                        />
                      </label>
                    </div>
                    {question.answer === 'something_found' && !linked && (
                      <Button
                        type="button"
                        kind="quiet"
                        onClick={() =>
                          set('findings', [
                            ...state.findings,
                            { id: nextItemId('F', state.findings), text: '', causeIds: [], questionId: question.id },
                          ])
                        }
                      >
                        Add a finding from {question.id}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </fieldset>
      )}

      <fieldset className="assurance-items">
        <legend>What it found</legend>
        {state.findings.length === 0 && <p className="safety-form-note">No findings. An audit can find nothing.</p>}
        {state.findings.map((finding, index) => (
          <div key={finding.id} className="assurance-item">
            <label>
              Finding {finding.id}
              <textarea
                rows={2}
                value={finding.text}
                onChange={(event) =>
                  set(
                    'findings',
                    state.findings.map((row, at) => (at === index ? { ...row, text: event.target.value } : row)),
                  )
                }
              />
            </label>
            {list && (
              <label>
                Question finding {finding.id} came from (optional)
                <select
                  value={finding.questionId}
                  onChange={(event) =>
                    set(
                      'findings',
                      state.findings.map((row, at) =>
                        at === index ? { ...row, questionId: event.target.value } : row,
                      ),
                    )
                  }
                >
                  <option value="">None</option>
                  {assuranceQuestions({ questionList: list }).map((question) => (
                    <option key={question.id} value={question.id}>
                      {question.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {causesNamed.length > 0 && (
              <fieldset className="assurance-causes-behind">
                <legend>Causes behind finding {finding.id} (optional)</legend>
                {causesNamed.map((cause) => (
                  <label key={cause.id} className="sms-check">
                    <input
                      type="checkbox"
                      checked={finding.causeIds.includes(cause.id)}
                      onChange={(event) =>
                        set(
                          'findings',
                          state.findings.map((row, at) =>
                            at === index
                              ? {
                                  ...row,
                                  causeIds: event.target.checked
                                    ? [...row.causeIds.filter((id) => id !== cause.id), cause.id]
                                    : row.causeIds.filter((id) => id !== cause.id),
                                }
                              : row,
                          ),
                        )
                      }
                    />
                    <span>{cause.id}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <Button
              type="button"
              kind="quiet"
              onClick={() =>
                set(
                  'findings',
                  state.findings.filter((_, at) => at !== index),
                )
              }
            >
              Remove finding {finding.id}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          kind="quiet"
          onClick={() =>
            set('findings', [
              ...state.findings,
              { id: nextItemId('F', state.findings), text: '', causeIds: [], questionId: '' },
            ])
          }
        >
          Add a finding
        </Button>
      </fieldset>

      <fieldset className="assurance-items">
        <legend>Actions it sets</legend>
        <p className="safety-form-note">
          Each action has what is to be done, an owner and a due date. Actions are set when this version is signed.
        </p>
        {state.actions.map((action, index) => {
          const locked = closed.has(action.id);
          const change = (patch: Partial<typeof action>) =>
            set(
              'actions',
              state.actions.map((row, at) => (at === index ? { ...row, ...patch } : row)),
            );
          return (
            <div key={action.id} className="assurance-item">
              <label>
                Action {action.id}
                <textarea
                  rows={2}
                  value={action.what}
                  disabled={locked}
                  onChange={(event) => change({ what: event.target.value })}
                />
              </label>
              <div className="safety-form-grid">
                <label>
                  Owner of action {action.id}
                  <select
                    value={action.ownerId}
                    disabled={locked}
                    onChange={(event) => change({ ownerId: event.target.value })}
                  >
                    <option value="">Choose a person</option>
                    {owners.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Due date of action {action.id}
                  <input
                    type="date"
                    value={action.dueOn}
                    disabled={locked}
                    onChange={(event) => change({ dueOn: event.target.value })}
                  />
                </label>
              </div>
              {state.findings.length > 0 && (
                <label>
                  Finding action {action.id} answers (optional)
                  <select
                    value={action.findingId}
                    disabled={locked}
                    onChange={(event) => change({ findingId: event.target.value })}
                  >
                    <option value="">None</option>
                    {state.findings.map((finding) => (
                      <option key={finding.id} value={finding.id}>
                        {finding.id}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="safety-form-grid">
                <label>
                  Check the effect of action {action.id} by (optional)
                  <input
                    type="date"
                    value={action.checkBy}
                    disabled={locked}
                    onChange={(event) => change({ checkBy: event.target.value })}
                  />
                </label>
                <label>
                  Who checks the effect of action {action.id}
                  <select
                    value={action.checkOwnerId}
                    disabled={locked}
                    onChange={(event) => change({ checkOwnerId: event.target.value })}
                  >
                    <option value="">The action’s owner</option>
                    {owners.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {state.actions.length > 1 && (
                <label>
                  Earlier action that action {action.id} follows (optional)
                  <select
                    value={action.followsActionId}
                    disabled={locked}
                    onChange={(event) => change({ followsActionId: event.target.value })}
                  >
                    <option value="">None</option>
                    {state.actions
                      .filter((other) => other.id !== action.id)
                      .map((other) => (
                        <option key={other.id} value={other.id}>
                          {other.id}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {causesNamed.length > 0 && (
                <label>
                  Cause action {action.id} addresses (optional)
                  <select
                    value={action.causeId}
                    disabled={locked}
                    onChange={(event) => change({ causeId: event.target.value })}
                  >
                    <option value="">None</option>
                    {causesNamed.map((cause) => (
                      <option key={cause.id} value={cause.id}>
                        {cause.id}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {locked ? (
                <p className="safety-form-note">Action {action.id} is closed and stays as it was closed.</p>
              ) : (
                <Button
                  type="button"
                  kind="quiet"
                  onClick={() =>
                    set(
                      'actions',
                      state.actions.filter((_, at) => at !== index),
                    )
                  }
                >
                  Remove action {action.id}
                </Button>
              )}
            </div>
          );
        })}
        <Button
          type="button"
          kind="quiet"
          onClick={() => set('actions', [...state.actions, emptyActionRow(nextItemId('A', state.actions))])}
        >
          Add an action
        </Button>
      </fieldset>

      {shown && draft.problems.length > 0 && (
        <Notice tone="attention" title="Not ready to record">
          <ul data-testid="assurance-problems">
            {draft.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      )}
      <FailureNotice failure={command.failure} />
      <div className="sms-rail-buttons">
        <Button kind="primary" type="submit" disabled={command.pending}>
          {command.pending ? 'Recording…' : revising ? 'Record the new version' : 'Record as a draft'}
        </Button>
        <Button type="button" kind="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** What the record holds: its type's facts, what it found, its actions and the hazards opened from it. */
export function AssuranceSections({
  client,
  detail,
  home,
  principal,
  onOpen,
  onRecorded,
  onFurtherAction,
}: {
  client: LedgerClient;
  detail: SmsRecordDetailResponse;
  home: SmsHomeResponse;
  principal: Principal;
  onOpen: (record: SmsLinkedRecord) => void;
  onRecorded: () => void;
  /** Starts a new version with a further action that follows this one. Absent when the person may not revise. */
  onFurtherAction?: (actionId: string) => void;
}) {
  const [checking, setChecking] = useState<string | null>(null);
  const body = detail.current.body as AssuranceBody;
  const view = detail.assurance;
  const [hazardFrom, setHazardFrom] = useState<AssuranceItemRef | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const hazardsOf = (item: AssuranceItemRef) =>
    (view?.hazards ?? []).filter((entry) => entry.item.kind === item.kind && entry.item.id === item.id);
  const mayOpenHazard = principal.capabilities.includes('sms:write');
  const hazardButton = (item: AssuranceItemRef) =>
    mayOpenHazard && (
      <Button
        kind="quiet"
        aria-expanded={hazardFrom?.kind === item.kind && hazardFrom.id === item.id}
        onClick={() => setHazardFrom(hazardFrom?.id === item.id && hazardFrom.kind === item.kind ? null : item)}
      >
        Open a hazard from {item.kind} {item.id}
      </Button>
    );
  return (
    <>
      <section className="safety-section" data-testid="assurance-facts">
        <div className="safety-section-heading">
          <h3>{assuranceTypeLabel(body.assuranceType)}</h3>
          {view?.signedVersion ? (
            <Badge tone="planned">Version {view.signedVersion} signed</Badge>
          ) : (
            <Badge tone="attention">Not signed yet</Badge>
          )}
        </div>
        <dl className="safety-facts">
          <div>
            <dt>Performed</dt>
            <dd>{body.completedOn ? `${body.performedOn} to ${body.completedOn}` : body.performedOn}</dd>
          </div>
          {body.occurredOn && (
            <div>
              <dt>Occurrence</dt>
              <dd>{body.occurredOn}</dd>
            </div>
          )}
          {body.system && (
            <div>
              <dt>System or change</dt>
              <dd>{body.system}</dd>
            </div>
          )}
          {body.counterpart && (
            <div>
              <dt>{body.assuranceType === 'hazard_notice_sent' ? 'Sent to' : 'Received from'}</dt>
              <dd>{body.counterpart}</dd>
            </div>
          )}
          {body.fromReport && (
            <div>
              <dt>Started from</dt>
              <dd>A safety report, linked below. Nothing of it is copied here.</dd>
            </div>
          )}
          <div>
            <dt>What it covered</dt>
            <dd>{body.scope}</dd>
          </div>
          <div>
            <dt>What it looked at</dt>
            <dd>{body.examined}</dd>
          </div>
        </dl>
      </section>

      {assuranceTypeListsCauses(body.assuranceType) && (
        <section className="safety-section" aria-label="Causes and contributing factors">
          <h3>Causes and contributing factors</h3>
          {!body.causes?.length && <p className="sms-empty">No cause or contributing factor recorded.</p>}
          <ul className="assurance-list">
            {(body.causes ?? []).map((cause) => (
              <li key={cause.id} data-testid={`assurance-cause-${cause.id}`}>
                <strong>{cause.id}</strong> {cause.statement}{' '}
                <small className="muted">
                  · {assuranceCauseKindWords[cause.kind]}
                  {causeMentions(body, cause.id)}
                </small>
              </li>
            ))}
          </ul>
        </section>
      )}

      {body.questionList && <QuestionsAnswered body={body} />}
      {body.questionList && view?.earlierFromList?.length ? (
        <ComparedWithEarlier body={body} earlier={view.earlierFromList} onOpen={onOpen} />
      ) : null}

      <section className="safety-section" aria-label="What it found">
        <h3>What it found</h3>
        {body.findings.length === 0 && <p className="sms-empty">No findings recorded.</p>}
        <ul className="assurance-list">
          {body.findings.map((finding) => (
            <li key={finding.id} data-testid={`assurance-finding-${finding.id}`}>
              <strong>{finding.id}</strong> {finding.text}
              {finding.questionId ? <small className="muted"> · from question {finding.questionId}</small> : null}
              {finding.causeIds?.length ? <small className="muted"> · from {listOfIds(finding.causeIds)}</small> : null}
              <HazardLinks hazards={hazardsOf({ kind: 'finding', id: finding.id })} onOpen={onOpen} />
              {hazardButton({ kind: 'finding', id: finding.id })}
              {hazardFrom?.kind === 'finding' && hazardFrom.id === finding.id && (
                <HazardFromAssuranceForm
                  client={client}
                  detail={detail}
                  home={home}
                  principal={principal}
                  item={hazardFrom}
                  onOpened={(id) => {
                    setHazardFrom(null);
                    onRecorded();
                    onOpen({ id, kind: 'hazard', title: '', status: '', confidentiality: 'ordinary' });
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="safety-section" aria-label="Actions">
        <h3>Actions</h3>
        {(view?.actions ?? []).length === 0 && <p className="sms-empty">No actions recorded.</p>}
        <ul className="assurance-list">
          {(view?.actions ?? []).map((action) => (
            <li key={action.id} data-testid={`assurance-action-${action.id}`}>
              <ActionLine action={action} />
              {action.closed && (
                <p className="muted">
                  Closed by {action.closed.by.name}, {time(action.closed.at, true)} {timeZoneLabel()}:{' '}
                  {action.closed.note}
                </p>
              )}
              {action.checks.map((check) => (
                <p key={check.decisionId} className="muted" data-testid={`assurance-check-${action.id}`}>
                  Effect checked {check.checkedOn} by {check.by.name}: {assuranceCheckResultWords[check.result]}
                  {check.lookAgainOn ? `; to look again by ${check.lookAgainOn}` : ''}. Looked at: {check.note}
                </p>
              ))}
              {action.checkDue && (
                <p className="muted">
                  Effect to be checked by {action.checkDue.on}, by {action.checkOwner.name}{' '}
                  {action.checkDue.overdue && <Badge tone="attention">Check overdue</Badge>}
                </p>
              )}
              <HazardLinks hazards={hazardsOf({ kind: 'action', id: action.id })} onOpen={onOpen} />
              <div className="sms-rail-buttons">
                {action.state === 'closed' && action.check.available && (
                  <Button
                    kind="quiet"
                    aria-expanded={checking === action.id}
                    onClick={() => setChecking(checking === action.id ? null : action.id)}
                  >
                    Record a check of action {action.id}
                  </Button>
                )}
                {action.checks.at(-1)?.result === 'not_effective' &&
                  onFurtherAction &&
                  !(view?.actions ?? []).some((other) => other.followsActionId === action.id) && (
                    <Button kind="quiet" onClick={() => onFurtherAction(action.id)}>
                      Set a further action after {action.id}
                    </Button>
                  )}
                {action.state === 'open' &&
                  (action.close.available ? (
                    <Button
                      kind="quiet"
                      aria-expanded={closing === action.id}
                      onClick={() => setClosing(closing === action.id ? null : action.id)}
                    >
                      Close action {action.id}
                    </Button>
                  ) : (
                    <small className="rail-muted">{action.close.reason}</small>
                  ))}
                {action.state !== 'proposed' && hazardButton({ kind: 'action', id: action.id })}
              </div>
              {checking === action.id && (
                <CheckActionForm
                  client={client}
                  detail={detail}
                  action={action}
                  onRecorded={() => {
                    setChecking(null);
                    onRecorded();
                  }}
                />
              )}
              {closing === action.id && (
                <CloseActionForm
                  client={client}
                  detail={detail}
                  action={action}
                  onRecorded={() => {
                    setClosing(null);
                    onRecorded();
                  }}
                />
              )}
              {hazardFrom?.kind === 'action' && hazardFrom.id === action.id && (
                <HazardFromAssuranceForm
                  client={client}
                  detail={detail}
                  home={home}
                  principal={principal}
                  item={hazardFrom}
                  onOpened={(id) => {
                    setHazardFrom(null);
                    onRecorded();
                    onOpen({ id, kind: 'hazard', title: '', status: '', confidentiality: 'ordinary' });
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

const listOfIds = (ids: string[]) => ids.join(', ');

/** The question lists the organization's adopted packs declare, read when a form may choose one. */
function useQuestionLists(client: LedgerClient, wanted: boolean): OrganizationQuestionList[] | null {
  const [lists, setLists] = useState<OrganizationQuestionList[] | null>(null);
  useEffect(() => {
    if (!wanted || lists) return;
    let current = true;
    client
      .request<QuestionListsResponse>('/v1/sms/question-lists')
      .then((response) => current && setLists(response.lists))
      .catch(() => current && setLists([]));
    return () => {
      current = false;
    };
  }, [client, wanted, lists]);
  return lists;
}

const answerWords = (answer: AssuranceAnswer | null | undefined) =>
  answer ? assuranceAnswerWords[answer] : answer === null ? 'Not answered yet' : 'Not asked';

/**
 * Every question of the list the record was run from with the auditor's answer, then what was not looked at as a
 * list of its own: the screen, and the page a person prints from it.
 */
export function QuestionsAnswered({ body }: { body: AssuranceBody }) {
  const list = body.questionList!;
  const notLookedAt = questionsNotLookedAt(body);
  const waiting = assuranceSigningProblems(body);
  return (
    <>
      <section className="safety-section" aria-label="Questions and answers" data-testid="assurance-questions">
        <h3>Questions and answers</h3>
        <p className="muted">
          Run from {list.title}, version {list.version}, as it was when this record was opened. The answers are the
          auditor’s own.
        </p>
        {list.sections.map((section) => (
          <div key={section.id}>
            <h4 className="sms-subhead">{section.title}</h4>
            <ul className="assurance-list">
              {section.questions.map((question) => {
                const findings = body.findings
                  .filter((finding) => finding.questionId === question.id)
                  .map((finding) => finding.id);
                return (
                  <li key={question.id} data-testid={`assurance-question-${question.id}`}>
                    <strong>{question.id}</strong> {question.text}
                    {question.reference && <small className="muted"> · {question.reference}</small>}
                    <br />
                    <span className="assurance-answer">{answerWords(question.answer ?? null)}</span>
                    {question.note ? `: ${question.note}` : ''}
                    {findings.length > 0 && <small className="muted"> · finding {listOfIds(findings)}</small>}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        {waiting.length > 0 && (
          <ul className="muted" data-testid="assurance-questions-waiting">
            {waiting.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
      </section>
      <section className="safety-section" aria-label="Not looked at" data-testid="assurance-not-looked-at">
        <h3>Not looked at</h3>
        {notLookedAt.length === 0 ? (
          <p className="sms-empty">No question is answered “not looked at”.</p>
        ) : (
          <ul className="assurance-list">
            {notLookedAt.map((question) => (
              <li key={question.id}>
                <strong>{question.id}</strong> {question.text}
                <small className="muted"> · {question.section}</small>
                {question.note ? `: ${question.note}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** For each question, the answer of an earlier audit from the same list and the answer of this one. */
function ComparedWithEarlier({
  body,
  earlier,
  onOpen,
}: {
  body: AssuranceBody;
  earlier: NonNullable<NonNullable<SmsRecordDetailResponse['assurance']>['earlierFromList']>;
  onOpen: (record: SmsLinkedRecord) => void;
}) {
  const [chosen, setChosen] = useState(earlier[0]!.record.id);
  const against = earlier.find((entry) => entry.record.id === chosen) ?? earlier[0]!;
  const rows = answersCompared(body, against.answers);
  const changed = rows.filter((row) => row.before !== row.now).length;
  return (
    <section
      className="safety-section assurance-compared"
      aria-label="Compared with an earlier audit"
      data-testid="assurance-compared"
    >
      <h3>Compared with an earlier audit</h3>
      <label>
        Earlier record run from this list
        <select value={against.record.id} onChange={(event) => setChosen(event.target.value)}>
          {earlier.map((entry) => (
            <option key={entry.record.id} value={entry.record.id}>
              {entry.record.title}, performed {entry.performedOn}, list version {entry.listVersion}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">
        {changed === 0
          ? 'Every question has the answer it had last time.'
          : `${changed} of ${rows.length} ${rows.length === 1 ? 'question has' : 'questions have'} another answer than last time.`}{' '}
        <Button
          kind="quiet"
          onClick={() => onOpen({ ...against.record, kind: 'assurance', confidentiality: 'ordinary' })}
        >
          Open the earlier record
        </Button>
      </p>
      <table className="sms-ledger-table">
        <thead>
          <tr>
            <th scope="col">Question</th>
            <th scope="col">Last time</th>
            <th scope="col">This time</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} data-testid={`assurance-compared-${row.id}`}>
              <th scope="row">
                {row.id} <span className="muted">{row.text}</span>
              </th>
              <td>{answerWords(row.before)}</td>
              <td>{row.before !== row.now ? <strong>{answerWords(row.now)}</strong> : answerWords(row.now)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Which findings name a cause and which actions address it, as the end of its line. */
function causeMentions(body: AssuranceBody, causeId: string): string {
  const findings = body.findings.filter((finding) => finding.causeIds?.includes(causeId)).map((finding) => finding.id);
  const actions = body.actions.filter((action) => action.causeId === causeId).map((action) => action.id);
  return `${findings.length ? ` · behind ${listOfIds(findings)}` : ''}${actions.length ? ` · addressed by ${listOfIds(actions)}` : ''}`;
}

function ActionLine({ action }: { action: SmsAssuranceActionView }) {
  const state =
    action.state === 'closed'
      ? { label: 'Closed', tone: 'neutral' as const }
      : action.state === 'proposed'
        ? { label: 'Set when signed', tone: 'advisory' as const }
        : action.overdue
          ? { label: 'Overdue', tone: 'attention' as const }
          : { label: 'Open', tone: 'planned' as const };
  return (
    <p>
      <strong>{action.id}</strong> {action.what}{' '}
      <small className="muted">
        · {action.owner.name} · due {action.dueOn}
        {action.findingId ? ` · answers ${action.findingId}` : ''}
        {action.causeId ? ` · addresses ${action.causeId}` : ''}
        {action.followsActionId ? ` · follows ${action.followsActionId}` : ''}
        {action.state !== 'closed' && action.checkBy ? ` · effect to be checked by ${action.checkBy}` : ''}
      </small>{' '}
      <Badge tone={state.tone}>{state.label}</Badge>
    </p>
  );
}

function HazardLinks({
  hazards,
  onOpen,
}: {
  hazards: NonNullable<SmsRecordDetailResponse['assurance']>['hazards'];
  onOpen: (record: SmsLinkedRecord) => void;
}) {
  if (!hazards.length) return null;
  return (
    <p className="muted">
      Hazards opened from it:{' '}
      {hazards.map((entry) => (
        <Button
          key={entry.record.id}
          kind="quiet"
          onClick={() => onOpen({ ...entry.record, kind: 'hazard', confidentiality: 'ordinary' })}
        >
          {entry.record.title}
        </Button>
      ))}
    </p>
  );
}

/** Records what was done on an open action and closes it. */
function CloseActionForm({
  client,
  detail,
  action,
  onRecorded,
}: {
  client: LedgerClient;
  detail: SmsRecordDetailResponse;
  action: SmsAssuranceActionView;
  onRecorded: () => void;
}) {
  const [basis] = useState(detail.basis);
  const [note, setNote] = useState('');
  const command = useCommand(client);
  async function save(event: FormEvent) {
    event.preventDefault();
    const result = await command.submit({
      kind: 'decision.record',
      subject: { kind: 'sms', id: detail.record.id },
      expectedRevision: basis.revision,
      expectedDependencyBasis: basis.dependencyBasis,
      decision: { kind: 'action.close', actionId: action.id, note: note.trim() },
    });
    if (result) onRecorded();
  }
  return (
    <form
      className="action-form safety-form"
      onSubmit={(event) => void save(event)}
      aria-label={`Close action ${action.id}`}
    >
      <label htmlFor={`close-${action.id}`}>What was done</label>
      <textarea
        id={`close-${action.id}`}
        rows={3}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        required
      />
      <p className="safety-form-note">Closing keeps the action as it was set, with what was done and who closed it.</p>
      <FailureNotice failure={command.failure} />
      <Button kind="primary" type="submit" disabled={command.pending || !note.trim()}>
        {command.pending ? 'Recording…' : `Close action ${action.id}`}
      </Button>
    </form>
  );
}

/** Records a check of whether a closed action had the effect intended. The closed action is not changed. */
function CheckActionForm({
  client,
  detail,
  action,
  onRecorded,
}: {
  client: LedgerClient;
  detail: SmsRecordDetailResponse;
  action: SmsAssuranceActionView;
  onRecorded: () => void;
}) {
  const [basis] = useState(detail.basis);
  const [checkedOn, setCheckedOn] = useState(today());
  const [result, setResult] = useState<AssuranceCheckResult | ''>('');
  const [lookAgainOn, setLookAgainOn] = useState('');
  const [note, setNote] = useState('');
  const command = useCommand(client);
  const ready = Boolean(result && checkedOn && note.trim() && (result !== 'not_yet' || lookAgainOn > checkedOn));
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!result) return;
    const sent = await command.submit({
      kind: 'decision.record',
      subject: { kind: 'sms', id: detail.record.id },
      expectedRevision: basis.revision,
      expectedDependencyBasis: basis.dependencyBasis,
      decision: {
        kind: 'action.check',
        actionId: action.id,
        note: note.trim(),
        checkedOn,
        result,
        ...(result === 'not_yet' ? { lookAgainOn } : {}),
      },
    });
    if (sent) onRecorded();
  }
  return (
    <form
      className="action-form safety-form"
      onSubmit={(event) => void save(event)}
      aria-label={`Record a check of action ${action.id}`}
    >
      <label>
        The day you looked
        <input type="date" value={checkedOn} max={today()} onChange={(event) => setCheckedOn(event.target.value)} />
      </label>
      <label htmlFor={`check-note-${action.id}`}>What you looked at</label>
      <textarea
        id={`check-note-${action.id}`}
        rows={3}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        required
      />
      <label>
        What it showed
        <select value={result} onChange={(event) => setResult(event.target.value as AssuranceCheckResult | '')}>
          <option value="">Choose</option>
          {assuranceCheckResultValues.map((value) => (
            <option key={value} value={value}>
              {assuranceCheckResultWords[value]}
            </option>
          ))}
        </select>
      </label>
      {result === 'not_yet' && (
        <label>
          Look again by
          <input type="date" value={lookAgainOn} onChange={(event) => setLookAgainOn(event.target.value)} />
        </label>
      )}
      <p className="safety-form-note">
        The check is recorded under your name beside the closed action, which stays as it was closed. If it did not have
        its effect, set a further action in a new version of this record.
      </p>
      <FailureNotice failure={command.failure} />
      <Button kind="primary" type="submit" disabled={command.pending || !ready}>
        {command.pending ? 'Recording…' : `Record the check of action ${action.id}`}
      </Button>
    </form>
  );
}

/** Opens a hazard from a finding or an action of the current version; the hazard keeps it as its origin. */
function HazardFromAssuranceForm({
  client,
  detail,
  home,
  principal,
  item,
  onOpened,
}: {
  client: LedgerClient;
  detail: SmsRecordDetailResponse;
  home: SmsHomeResponse;
  principal: Principal;
  item: AssuranceItemRef;
  onOpened: (id: string) => void;
}) {
  const [versionNumber] = useState(detail.record.versionNumber);
  const [draft, setDraft] = useState({ title: '', description: '', consequence: '', ownerId: principal.id });
  const command = useCommand(client);
  const set = (field: keyof typeof draft) => (event: { target: { value: string } }) =>
    setDraft((previous) => ({ ...previous, [field]: event.target.value }));
  async function save(event: FormEvent) {
    event.preventDefault();
    const result = await command.submit({
      kind: 'sms.record.open',
      record: {
        kind: 'hazard',
        schema: 'sms.hazard.1',
        title: draft.title.trim(),
        ownerId: draft.ownerId,
        body: {
          description: draft.description.trim(),
          consequence: draft.consequence.trim(),
          source: { kind: 'assurance' },
        },
      },
      origin: { kind: 'assurance', recordId: detail.record.id, versionNumber, item },
    });
    if (result?.command.subject) onOpened(result.command.subject.id);
  }
  const key = `${item.kind}-${item.id}`;
  return (
    <form
      className="action-form safety-form"
      onSubmit={(event) => void save(event)}
      aria-label={`Open a hazard from ${item.kind} ${item.id}`}
    >
      <p className="safety-form-note">
        The hazard keeps {item.kind} {item.id} of version {versionNumber} as where it came from.
      </p>
      <label htmlFor={`hazard-title-${key}`}>Hazard</label>
      <input id={`hazard-title-${key}`} value={draft.title} onChange={set('title')} maxLength={200} required />
      <label htmlFor={`hazard-description-${key}`}>What could go wrong, and where</label>
      <textarea
        id={`hazard-description-${key}`}
        rows={3}
        value={draft.description}
        onChange={set('description')}
        required
      />
      <label htmlFor={`hazard-consequence-${key}`}>Worst credible outcome</label>
      <textarea
        id={`hazard-consequence-${key}`}
        rows={2}
        value={draft.consequence}
        onChange={set('consequence')}
        required
      />
      <label htmlFor={`hazard-owner-${key}`}>Owner</label>
      <select id={`hazard-owner-${key}`} value={draft.ownerId} onChange={set('ownerId')}>
        {home.people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </select>
      <FailureNotice failure={command.failure} />
      <Button kind="primary" type="submit" disabled={command.pending}>
        {command.pending ? 'Recording…' : 'Open the hazard'}
      </Button>
    </form>
  );
}

/** The rail's next step: sign the draft, or what a signed version means. */
export function AssuranceNextStep({ detail, onSign }: { detail: SmsRecordDetailResponse; onSign: () => void }) {
  const signed = detail.record.status === 'signed';
  return (
    <section className="safety-next-action">
      <span className="safety-stage-label">Next step</span>
      {signed ? (
        <p>
          Version {detail.record.versionNumber} is signed. A new version needs a new signature; closing an action does
          not.
        </p>
      ) : (
        <>
          <p>
            Version {detail.record.versionNumber} is a draft. Its actions are set when someone with the authority to
            adopt safety documentation signs it.
          </p>
          {detail.actions.adopt.available ? (
            <Button kind="next" onClick={onSign}>
              Review and sign
            </Button>
          ) : (
            <p className="rail-muted" data-testid="sign-unavailable">
              {detail.actions.adopt.reason}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** The Safety home's list: open actions due in the next 30 days and overdue ones, by owner. */
export function AssuranceActionsDue({
  groups,
  checks = false,
  onOpen,
}: {
  groups: SmsHomeResponse['assuranceActions'];
  /** The list of checks of closed actions' effect, by the person who checks, in place of open actions. */
  checks?: boolean;
  onOpen: (recordId: string) => void;
}) {
  const words = checks
    ? {
        title: 'Checks of an action’s effect due',
        intro:
          'Closed actions whose effect is to be checked in the next 30 days, and those past that day, by the person who checks.',
        none: 'No check of an action’s effect is due in the next 30 days or overdue.',
        due: 'check by',
        testid: 'checks-due',
      }
    : {
        title: 'Safety assurance actions due',
        intro: 'Open actions due in the next 30 days, and those past their due date, by owner.',
        none: 'No safety assurance action is due in the next 30 days or overdue.',
        due: 'due',
        testid: 'actions-due',
      };
  const count = groups.reduce((sum, group) => sum + group.actions.length, 0);
  const overdue = groups.reduce((sum, group) => sum + group.actions.filter((action) => action.overdue).length, 0);
  return (
    <section className="safety-section sms-attention" aria-label={words.title}>
      <div className="safety-section-heading">
        <h3>
          {words.title} <span className={overdue ? 'sms-count' : 'sms-count sms-count--quiet'}>{count}</span>
        </h3>
      </div>
      <p className="muted">{words.intro}</p>
      {count === 0 ? (
        <p className="sms-empty">{words.none}</p>
      ) : (
        groups.map((group) => (
          <div key={group.owner.id} className="assurance-owner" data-testid={`${words.testid}-${group.owner.id}`}>
            <h4>{group.owner.name}</h4>
            <ul className="assurance-list">
              {group.actions.map((action) => (
                <li key={`${action.recordId}-${action.actionId}`}>
                  <button className="hazard-row sms-row" onClick={() => onOpen(action.recordId)}>
                    <span>
                      <strong>
                        {action.actionId} · {action.what}
                      </strong>
                      <small>
                        {action.recordTitle} · {assuranceTypeLabel(action.assuranceType)} · {words.due} {action.dueOn}
                      </small>
                    </span>
                    <span className="sms-row-facts">
                      {action.overdue && <Badge tone="attention">Overdue</Badge>}
                      <span className="sms-row-action">Open →</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
