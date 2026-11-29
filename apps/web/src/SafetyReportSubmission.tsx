import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { LedgerClient } from '@ledger/contracts/client';
import type {
  LinkSafetyReport,
  ReportFormQuestions,
  SafetyReportReceipt,
  SafetyReportStatus,
  SignedInSafetyReport,
} from '@ledger/contracts';
import { Button, Notice } from '@ledger/ui';
import { plainError } from './sms-labels.js';
import { OutboxSummary, useOutbox } from './DeviceOutbox.js';
import type { OutboxEntry } from './outbox.js';
import { QuestionFields } from './ReportQuestions.js';
import { answeredFields, anyAnswered, noQuestions, valuesFor, type QuestionValues } from './report-questions.js';

// Submitting a safety report: from any screen when signed in, and from the reporting link's page without signing in.
// What each keeps is in docs/design/report-submission.md; what the forms say here must stay true to it.

interface Draft {
  whatWasSeen: string;
  occurredAt: string;
  where: string;
  contact: string;
  /** Answers to the organization's questions, by question id. */
  answers?: QuestionValues;
}
const blank = (): Draft => ({ whatWasSeen: '', occurredAt: '', where: '', contact: '', answers: {} });

/** What a signed-in person has typed and not sent. It is kept in memory while the page is open, never in storage. */
export interface SignedInReportDraft extends Draft {
  named: boolean;
}
export const blankSignedInReport = (): SignedInReportDraft => ({ ...blank(), named: false });
export const reportDraftStarted = (draft: SignedInReportDraft): boolean =>
  Boolean(
    draft.whatWasSeen.trim() ||
    draft.occurredAt ||
    draft.where.trim() ||
    draft.contact.trim() ||
    draft.named ||
    anyAnswered(draft.answers),
  );

/**
 * The report's fields as the API takes them, with the answers to the questions shown. The time is read on the
 * reporter's own device. With no question answered it is exactly the report it was before there were questions.
 */
function reportFields(draft: Draft, form: ReportFormQuestions): Omit<SignedInSafetyReport, 'named'> {
  const occurred = draft.occurredAt ? new Date(draft.occurredAt) : undefined;
  return {
    whatWasSeen: draft.whatWasSeen.trim(),
    ...(occurred && Number.isFinite(occurred.getTime()) ? { occurredAt: occurred.toISOString() } : {}),
    ...(draft.where.trim() ? { where: draft.where.trim() } : {}),
    ...(draft.contact.trim() ? { contact: draft.contact.trim() } : {}),
    ...answeredFields(form, draft.answers ?? {}),
  };
}

function ReportFields({
  draft,
  onChange,
  idPrefix,
  questions,
  children,
}: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  idPrefix: string;
  questions: ReportFormQuestions;
  children?: ReactNode;
}) {
  const set = (field: keyof Draft) => (event: { target: { value: string } }) =>
    onChange({ ...draft, [field]: event.target.value });
  return (
    <>
      <label htmlFor={`${idPrefix}-seen`}>What happened or what you saw</label>
      <textarea
        id={`${idPrefix}-seen`}
        data-first-field
        rows={6}
        value={draft.whatWasSeen}
        onChange={set('whatWasSeen')}
        maxLength={8000}
        required
      />
      <label htmlFor={`${idPrefix}-when`}>When it happened, on this device&apos;s clock (optional)</label>
      <input id={`${idPrefix}-when`} type="datetime-local" value={draft.occurredAt} onChange={set('occurredAt')} />
      <label htmlFor={`${idPrefix}-where`}>Where it happened (optional)</label>
      <input id={`${idPrefix}-where`} value={draft.where} onChange={set('where')} maxLength={200} />
      <p className="safety-form-note">A site, an aircraft or a place people know. Never coordinates.</p>
      <QuestionFields
        questions={questions.questions}
        values={draft.answers ?? {}}
        onChange={(answers) => onChange({ ...draft, answers })}
        idPrefix={idPrefix}
      />
      {children}
      <label htmlFor={`${idPrefix}-contact`}>A way to reach you (optional)</label>
      <input id={`${idPrefix}-contact`} value={draft.contact} onChange={set('contact')} maxLength={200} />
      <p className="safety-form-note">
        Optional. If you give one, the people cleared to read safety reports can see it.
      </p>
      <p className="safety-form-note">Files and photos cannot be sent with a report.</p>
    </>
  );
}

/** The receipt code, shown once. A report sent again from this device after its first answer was lost has none. */
function ReceiptShown({ receipt, onDone }: { receipt: { code?: string }; onDone?: () => void }) {
  return (
    <section className="safety-report-receipt" aria-label="Report received">
      <h3>Your report is received</h3>
      {receipt.code ? (
        <>
          <p>Your receipt code:</p>
          <p className="safety-report-code" data-testid="receipt-code">
            {receipt.code}
          </p>
          <p className="safety-form-note">
            Write it down now: Ledger keeps no copy it can show again. With it, anyone can see only whether this report
            is received or closed, on the page at /report.
          </p>
        </>
      ) : (
        <p className="safety-form-note">
          Ledger already had it: its receipt code was in an answer this device did not get, and Ledger cannot show it
          again.
        </p>
      )}
      {onDone && (
        <Button kind="primary" onClick={onDone}>
          Done
        </Button>
      )}
    </section>
  );
}

/**
 * Report a safety concern while signed in, from any screen: a native modal dialog, so focus moves into it, stays in it
 * and returns to the button that opened it. Escape and Close keep the draft, which the caller holds while the page is
 * open; Discard clears it.
 */
export function SubmitReportDialog({
  client,
  draft,
  onDraft,
  onClose,
  questions,
}: {
  client: LedgerClient;
  draft: SignedInReportDraft;
  onDraft: (draft: SignedInReportDraft) => void;
  onClose: () => void;
  /**
   * The organization's questions, read once after sign-in and held in the page's memory. Opening this dialog sends no
   * request: one made here would sit in a request log beside the report's time.
   */
  questions: ReportFormQuestions;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [resumed] = useState(() => reportDraftStarted(draft));
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ code?: string } | null>(null);
  const outbox = useOutbox();
  // A refused report kept on this device, being corrected here.
  const [revising, setRevising] = useState<OutboxEntry | null>(null);
  const [kept, setKept] = useState<string | null>(null);

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    element.querySelector<HTMLElement>('[data-first-field]')?.focus();
    return () => {
      element.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  /** Keeps the report on this device first, then sends it: it reaches Ledger now, or when the connection returns. */
  async function keepAndSend(kept: NonNullable<typeof outbox>) {
    const typed = { ...draft };
    const { entry, outcome } = await kept.save(
      (writtenAt) => ({
        kind: 'report',
        report: { ...reportFields(typed, questions), named: typed.named, writtenAt },
        // Kept to correct the entry if Ledger refuses it: the answers, and the questions as they were shown.
        draft: { ...typed, ...(questions.questions.length ? { questions } : {}) },
      }),
      revising ?? undefined,
    );
    if (outcome.kind === 'acknowledged') {
      onDraft(blankSignedInReport());
      setRevising(null);
      setReceipt(outcome.receipt.reference ? { code: outcome.receipt.reference } : {});
    } else if (outcome.kind === 'refused') {
      // Refused while the person is here: the form still holds what they typed, so the device keeps no copy.
      if (!revising) await kept.discard(entry.id);
      setFailure(outcome.reasons.join(' '));
    } else {
      onDraft(blankSignedInReport());
      setRevising(null);
      setKept(outcome.reason);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    try {
      if (outbox) return await keepAndSend(outbox);
      const body: SignedInSafetyReport = { ...reportFields(draft, questions), named: draft.named };
      const answer = await client.request<SafetyReportReceipt>('/v1/safety-reports', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      onDraft(blankSignedInReport());
      setReceipt(answer.receipt);
    } catch (error) {
      setFailure(plainError(error).message);
    } finally {
      setPending(false);
    }
  }
  return createPortal(
    <dialog
      ref={dialog}
      className="safety-report-dialog"
      aria-label="Report a safety concern"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
    >
      {receipt ? (
        <ReceiptShown receipt={receipt} onDone={onClose} />
      ) : kept ? (
        <section className="safety-report-receipt" aria-label="Report kept on this device">
          <h3>Your report is kept on this device</h3>
          <p className="safety-form-note">
            {kept} It is sent under your sign-in when Ledger can take it, and deleted from this device as soon as Ledger
            has it. Its receipt code is then under Show what is kept on this device.
          </p>
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        </section>
      ) : (
        <form className="action-form safety-form" onSubmit={(event) => void submit(event)}>
          <h3>Report a safety concern</h3>
          <p className="safety-form-note">
            Only the people cleared to read safety reports can read it. It is stored as sent through the
            organization&apos;s safety reporting channel: unless you put your name or a way to reach you on it, nothing
            Ledger keeps says it was you.
          </p>
          {outbox && (
            <p className="safety-form-note">
              Once you send it, it is kept on this device until Ledger has it, even without a connection, and then
              deleted from the device.
            </p>
          )}
          {resumed && (
            <p className="safety-form-note" data-testid="report-draft-kept">
              Your unsent report is as you left it. It is kept only while this page stays open, and nothing is sent
              until you send it.
            </p>
          )}
          <ReportFields
            draft={draft}
            onChange={(fields) => onDraft({ ...draft, ...fields })}
            idPrefix="signed-in-report"
            questions={questions}
          >
            <label className="safety-report-named">
              <input
                type="checkbox"
                checked={draft.named}
                onChange={(event) => onDraft({ ...draft, named: event.target.checked })}
              />
              Put my name on this report
            </label>
          </ReportFields>
          {failure && (
            <Notice tone="alert" title="The report was not sent">
              {failure}
            </Notice>
          )}
          <div className="safety-report-actions">
            <Button kind="primary" type="submit" disabled={pending}>
              {pending ? 'Sending…' : 'Send report'}
            </Button>
            <Button type="button" onClick={onClose} disabled={pending}>
              Close
            </Button>
            {reportDraftStarted(draft) && (
              <Button type="button" kind="quiet" disabled={pending} onClick={() => onDraft(blankSignedInReport())}>
                Discard
              </Button>
            )}
          </div>
          <p className="safety-form-note">Close keeps what you typed while this page stays open; Discard clears it.</p>
          <OutboxSummary
            kind="report"
            onCorrect={(entry) => {
              if (entry.content.kind !== 'report') return;
              // The answers that still answer a question the form shows now; the kept questions are not shown again.
              const { questions: _shown, answers, ...typed } = entry.content.draft;
              onDraft({ ...typed, answers: valuesFor(questions.questions, answers) });
              setRevising(entry);
              setFailure(entry.state.status === 'refused' ? entry.state.reasons.join(' ') : null);
            }}
          />
        </form>
      )}
    </dialog>,
    document.body,
  );
}

const statusWords: Record<SafetyReportStatus['status'], string> = {
  received: 'Received. It is not closed yet.',
  closed: 'Received and closed.',
};

function ReceiptCheck({ client }: { client: LedgerClient }) {
  const [code, setCode] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function check(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    try {
      const status = await client.request<SafetyReportStatus>('/v1/safety-reports/receipt', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      });
      setAnswer(statusWords[status.status]);
    } catch (error) {
      setAnswer(plainError(error).message);
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="action-form safety-form" aria-label="Check a report" onSubmit={(event) => void check(event)}>
      <h3>Check a report you sent</h3>
      <label htmlFor="receipt-code">Receipt code</label>
      <input id="receipt-code" value={code} onChange={(event) => setCode(event.target.value)} required />
      <Button type="submit" disabled={pending}>
        {pending ? 'Checking…' : 'Check'}
      </Button>
      {answer && (
        <p role="status" data-testid="receipt-status">
          {answer}
        </p>
      )}
    </form>
  );
}

/** The token of the link this page was opened with: the part after #, which the browser never sends to a server. */
function linkToken(): string | null {
  const fragment = window.location.hash.replace(/^#/, '');
  return fragment ? decodeURIComponent(fragment) : null;
}

/** The page a reporting link opens. It needs no sign-in. Opened without a link, it only checks a receipt code. */
export function PublicReportPage({ apiUrl }: { apiUrl: string }) {
  const [client] = useState(() => new LedgerClient(apiUrl, ''));
  const [token] = useState(linkToken);
  const [draft, setDraft] = useState(blank);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SafetyReportReceipt['receipt'] | null>(null);
  // The organization's questions: the one thing this page reads before a report is sent. The token goes in the body.
  // A link that is not in use, or no connection, shows the form without questions; sending then says what is wrong.
  const [questions, setQuestions] = useState<ReportFormQuestions>(noQuestions);
  useEffect(() => {
    if (!token) return;
    let current = true;
    client
      .request<ReportFormQuestions>('/v1/safety-report-links/form', {
        method: 'POST',
        body: JSON.stringify({ token }),
      })
      .then(
        (form) => current && setQuestions(form),
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [client, token]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!token) return;
    setPending(true);
    setFailure(null);
    try {
      const body: LinkSafetyReport = { ...reportFields(draft, questions), token };
      const answer = await client.request<SafetyReportReceipt>('/v1/safety-report-links/submissions', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setReceipt(answer.receipt);
      setDraft(blank());
    } catch (error) {
      setFailure(plainError(error).message);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="safety-report-page">
      {receipt ? (
        <ReceiptShown receipt={receipt} />
      ) : token ? (
        <form
          className="action-form safety-form"
          aria-label="Send a safety report"
          onSubmit={(event) => void submit(event)}
        >
          <h2>Send a safety report</h2>
          <p className="safety-form-note">
            You do not sign in, and Ledger keeps no account, address or browser details with what you send. Only the
            people your organization has cleared to read safety reports can read it.
          </p>
          <ReportFields draft={draft} onChange={setDraft} idPrefix="link-report" questions={questions} />
          {failure && (
            <Notice tone="alert" title="The report was not sent">
              {failure}
            </Notice>
          )}
          <Button kind="primary" type="submit" disabled={pending}>
            {pending ? 'Sending…' : 'Send report'}
          </Button>
        </form>
      ) : (
        <p className="safety-form-note">
          To send a report, open the reporting link your organization gave you. You can check a report you already sent
          below.
        </p>
      )}
      <ReceiptCheck client={client} />
    </div>
  );
}
