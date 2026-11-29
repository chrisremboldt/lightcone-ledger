import { randomBytes, randomUUID } from 'node:crypto';
import {
  offeredClassifications,
  offeredQuestions,
  REPORT_FORM_LIMITS,
  type ReportAnswer,
  type ReportBody,
  type ReportClassification,
  type ReportClassifiedResponse,
  type ReportClassify,
  type ReportFormBody,
  type ReportFormInForceResponse,
  type ReportFormQuestions,
  type ReportFormVersionRef,
  type ReportsToClassify,
  type SafetyReportCounts,
  type SafetyReportCountsQuery,
  type SmsDecisionRecord,
  type SmsRecordDraft,
  type SmsReportFormAdoptionOutcome,
  type SubmittedAnswer,
} from '@ledger/contracts';
import { canonicalDigest, canonicalize, sha256 } from '@ledger/integrity';
import { appendEvent, DomainError, type AuthContext, type PoolClient } from '@ledger/persistence';
import { monthBefore, monthsBetween } from './reports.js';

// An organization's report form, the classifications people cleared to read reports mark a safety report with, and
// the counts of reports by classification (docs/design/report-classification.md). What a report is classified as is
// restricted like what it says: it is written in one table whose content the API's role cannot select, and it leaves
// the database only through two functions that check sms:report:read and retain the reading.

const READ_REPORTS = 'sms:report:read';

interface FormVersionRow {
  record_id: string;
  version_number: number;
  title: string;
  body: ReportFormBody;
  body_digest: string;
  adoption: SmsDecisionRecord;
}

/** Every version of a report form that was ever adopted, the one in force first. */
async function adoptedFormVersions(client: Pick<PoolClient, 'query'>, tenantId: string): Promise<FormVersionRow[]> {
  const rows = await client.query<FormVersionRow & { outcome: SmsReportFormAdoptionOutcome }>(
    `SELECT v.record_id,v.version_number,v.title,v.body,v.body_digest,d.record AS adoption,d.record->'outcome' AS outcome
     FROM decisions d JOIN sms_record_versions v ON v.tenant_id=d.tenant_id AND v.record_id=d.subject_id
      AND v.version_number=(d.record#>>'{outcome,form,versionNumber}')::int
     WHERE d.tenant_id=$1 AND d.kind='report-form.adopt' AND d.record->>'version'='sms.decision.1'
     ORDER BY d.recorded_at DESC,d.id DESC`,
    [tenantId],
  );
  for (const row of rows.rows)
    if (row.outcome.form.bodyDigest !== row.body_digest)
      throw new DomainError(409, 'report_form_unavailable', 'The adopted report form version is unavailable');
  return rows.rows;
}

export interface AdoptedReportForm {
  ref: ReportFormVersionRef;
  title: string;
  body: ReportFormBody;
  adoption: SmsDecisionRecord;
}

const refOf = (row: FormVersionRow): ReportFormVersionRef => ({
  recordId: row.record_id,
  versionNumber: row.version_number,
  bodyDigest: row.body_digest,
});

/** The report form in force: the version the latest adoption names. */
export async function adoptedReportForm(
  client: Pick<PoolClient, 'query'>,
  tenantId: string,
): Promise<AdoptedReportForm | null> {
  const [row] = await adoptedFormVersions(client, tenantId);
  return row ? { ref: refOf(row), title: row.title, body: row.body, adoption: row.adoption } : null;
}

function questionsOf(body: ReportFormBody | undefined): ReportFormQuestions {
  const questions = body ? offeredQuestions(body) : [];
  return { questions, questionsDigest: canonicalDigest(questions) };
}

/** The questions both report forms show now, and nothing else. A plain read: it takes no lock. */
export async function reportFormQuestions(
  client: Pick<PoolClient, 'query'>,
  tenantId: string,
): Promise<ReportFormQuestions> {
  return questionsOf((await adoptedReportForm(client, tenantId))?.body);
}

function refuseAnswer(code: string, message: string): never {
  throw new DomainError(400, code, message);
}

/**
 * The answers of a submitted report as its protected content keeps them: the question's words and the chosen label
 * copied from the adopted version whose questions have the digest the form was shown with. Any version ever adopted
 * is taken, so a report written before the form changed is not refused later.
 */
export async function resolveReportAnswers(
  client: Pick<PoolClient, 'query'>,
  tenantId: string,
  answers: readonly SubmittedAnswer[] | undefined,
  questionsDigest: string | undefined,
): Promise<{ form: ReportFormVersionRef; answers: ReportAnswer[] } | undefined> {
  if (!answers?.length) return undefined;
  if (!questionsDigest)
    refuseAnswer('questions_digest_required', 'Answers are sent with the digest of the questions they answer');
  const version = (await adoptedFormVersions(client, tenantId)).find(
    (row) => questionsOf(row.body).questionsDigest === questionsDigest,
  );
  if (!version)
    refuseAnswer(
      'report_questions_unknown',
      'These answers are to questions your organization’s report form has never asked. Open the form again and answer the questions it shows',
    );
  const offered = offeredQuestions(version.body);
  const seen = new Set<string>();
  const kept = answers.map((answer): ReportAnswer => {
    const question = offered.find((entry) => entry.id === answer.questionId);
    if (!question || seen.has(answer.questionId))
      refuseAnswer(
        'report_answer_not_offered',
        question
          ? 'A question is answered twice; give one answer to each question'
          : 'An answer is to a question the form did not ask',
      );
    seen.add(answer.questionId);
    const words = { questionId: question.id, question: question.label };
    if ('choice' in answer) {
      const choice = question.kind === 'choice' ? question.choices.find((entry) => entry.id === answer.choice) : null;
      if (!choice)
        refuseAnswer('report_answer_not_offered', `“${question.label}” was answered with a choice it does not offer`);
      return { ...words, choice: { id: choice.id, label: choice.label } };
    }
    const text = answer.text.trim();
    if (question.kind !== 'text' || !text || text.length > REPORT_FORM_LIMITS.text)
      refuseAnswer(
        'report_answer_not_offered',
        question.kind === 'text'
          ? `The answer to “${question.label}” has more than ${REPORT_FORM_LIMITS.text} characters`
          : `“${question.label}” is answered by choosing one of its answers`,
      );
    return { ...words, text };
  });
  return { form: refOf(version), answers: kept };
}

/**
 * Refuses a report a person records as received whose answers are not exactly answers to an adopted version of the
 * form: the version it names, each question once, in that version's own words.
 */
export async function requireRecordedReportAnswers(
  client: PoolClient,
  tenantId: string,
  draft: SmsRecordDraft,
): Promise<void> {
  if (draft.kind !== 'report') return;
  const { form, answers } = draft.body as ReportBody;
  if (!form && !answers) return;
  if (!form || !answers)
    refuseAnswer('report_answers_incomplete', 'Answers are recorded with the version of the report form they answer');
  const version = (await adoptedFormVersions(client, tenantId)).find(
    (row) =>
      row.record_id === form.recordId &&
      row.version_number === form.versionNumber &&
      row.body_digest === form.bodyDigest,
  );
  if (!version)
    refuseAnswer('report_form_not_adopted', 'The answers name a version of the report form that was never adopted');
  const offered = offeredQuestions(version.body);
  const seen = new Set<string>();
  for (const answer of answers) {
    const question = offered.find((entry) => entry.id === answer.questionId);
    const choice =
      question?.kind === 'choice' && 'choice' in answer
        ? question.choices.find((entry) => entry.id === answer.choice.id)
        : undefined;
    const matches =
      question &&
      !seen.has(answer.questionId) &&
      answer.question === question.label &&
      ('choice' in answer ? choice?.label === answer.choice.label : question.kind === 'text');
    if (!matches)
      refuseAnswer(
        'report_answer_not_offered',
        'An answer does not match a question of that version of the report form, in its own words',
      );
    seen.add(answer.questionId);
  }
}

/** GET /v1/sms/report-form: the form in force and the organization's report form records. Needs sms:read. */
export async function getReportFormInForce(
  client: PoolClient,
  principal: AuthContext,
): Promise<ReportFormInForceResponse> {
  if (!principal.capabilities.includes('sms:read'))
    throw new DomainError(403, 'capability_required', 'Reading the report form requires sms:read', {
      capability: 'sms:read',
    });
  const inForce = await adoptedReportForm(client, principal.tenantId);
  const records = await client.query<{
    id: string;
    title: string;
    status: string;
    version_number: number;
    updated_at: Date;
  }>(
    `SELECT id,title,status,version_number,updated_at FROM sms_records WHERE tenant_id=$1 AND kind='report_form'
     ORDER BY updated_at DESC,id LIMIT 50`,
    [principal.tenantId],
  );
  return {
    form: inForce && {
      ...inForce.ref,
      title: inForce.title,
      body: inForce.body,
      adoptedBy: { id: inForce.adoption.actor.principalId, name: inForce.adoption.actor.name },
      adoptedAt: inForce.adoption.recordedAt,
    },
    records: records.rows.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      versionNumber: row.version_number,
      updatedAt: row.updated_at.toISOString(),
    })),
  };
}

export const classificationStream = (recordId: string) => `sms-report-classification:${recordId}`;

function requireReportReader(principal: AuthContext, message: string): void {
  if (!principal.capabilities.includes(READ_REPORTS))
    throw new DomainError(403, 'capability_required', message, { capability: READ_REPORTS });
  if (principal.kind !== 'human')
    throw new DomainError(403, 'person_required', 'Only a person reads or classifies safety reports');
}

/**
 * Records a classification of a safety report: a row of its own, on a stream of its own, by a person cleared to read
 * reports. The report is not touched. The journal event and the command record hold the report's id, the sequence and
 * a salted digest, never a classification or the note.
 *
 * Locks, after the caller's: the report's row FOR SHARE, then the classification stream (docs/design/lock-order.md).
 */
export async function classifyReport(
  client: PoolClient,
  principal: AuthContext,
  recordId: string,
  input: ReportClassify,
): Promise<ReportClassifiedResponse> {
  requireReportReader(principal, 'Classifying a safety report needs permission to read safety reports');
  if (!principal.capabilities.includes('sms:write'))
    throw new DomainError(403, 'capability_required', 'Classifying a safety report needs sms:write', {
      capability: 'sms:write',
    });
  const report = (
    await client.query<{ kind: string }>('SELECT kind FROM sms_records WHERE tenant_id=$1 AND id=$2 FOR SHARE', [
      principal.tenantId,
      recordId,
    ])
  ).rows[0];
  if (!report) throw new DomainError(404, 'sms_record_not_found', 'The record was not found in your organization');
  if (report.kind !== 'report') throw new DomainError(400, 'not_a_safety_report', 'Only a safety report is classified');
  const form = await adoptedReportForm(client, principal.tenantId);
  const offered = new Set(form ? offeredClassifications(form.body).map((entry) => entry.id) : []);
  if (!form || !offered.size)
    throw new DomainError(
      409,
      'classifications_not_adopted',
      'Your organization has not adopted a report form with classifications yet',
    );
  const ids = [...new Set(input.classifications)];
  if (ids.some((id) => !offered.has(id)))
    throw new DomainError(
      400,
      'classification_not_offered',
      'A classification named is not one the report form in force offers',
    );
  const stream = classificationStream(recordId);
  await client.query('INSERT INTO streams(id,tenant_id,name) VALUES($1,$2,$3) ON CONFLICT(tenant_id,name) DO NOTHING', [
    randomUUID(),
    principal.tenantId,
    stream,
  ]);
  const head = (
    await client.query<{ sequence: string }>('SELECT sequence FROM streams WHERE tenant_id=$1 AND name=$2 FOR UPDATE', [
      principal.tenantId,
      stream,
    ])
  ).rows[0]!;
  const recorded = Number(head.sequence);
  if (recorded !== input.expectedSequence)
    throw new DomainError(
      409,
      'stale_basis',
      'This report’s classification changed since you opened it; review it and classify again',
      { currentSequence: recorded },
    );
  if (!recorded && !ids.length)
    throw new DomainError(400, 'classification_required', 'Choose at least one classification');
  const sequence = recorded + 1;
  const note = input.note?.trim();
  const content = { form: form.ref, classifications: ids, ...(note ? { note } : {}) };
  const salt = randomBytes(32).toString('hex');
  const canonical = canonicalize({ salt, recordId, sequence, content });
  const contentDigest = sha256(canonical);
  const retained = { recordId, sequence, contentDigest };
  const event = await appendEvent(client, principal, { type: 'sms.report.classify', stream, payload: retained });
  await client.query(
    `INSERT INTO safety_report_classifications(id,tenant_id,record_id,sequence,names_any,salt,content,
     content_canonical,content_digest,actor_id,recorded_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      event.id,
      principal.tenantId,
      recordId,
      sequence,
      ids.length > 0,
      salt,
      content,
      canonical,
      contentDigest,
      principal.id,
      event.received_at,
    ],
  );
  await client.query(
    'INSERT INTO command_records(id,tenant_id,kind,actor_id,recorded_at,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [
      event.id,
      principal.tenantId,
      'sms.report.classify',
      principal.id,
      event.received_at,
      { kind: 'sms.report.classify', ...retained },
    ],
  );
  return {
    classification: { id: event.id, recordId, sequence, contentDigest, recordedAt: event.received_at.toISOString() },
  };
}

/** The answer a repeat of a classification under its idempotency key is given: what was recorded, read back. */
export async function readClassified(
  client: PoolClient,
  tenantId: string,
  id: string,
): Promise<ReportClassifiedResponse> {
  const row = (
    await client.query<{ record_id: string; sequence: number; content_digest: string; recorded_at: Date }>(
      'SELECT record_id,sequence,content_digest,recorded_at FROM safety_report_classifications WHERE tenant_id=$1 AND id=$2',
      [tenantId, id],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, 'classification_not_found', 'The classification was not found');
  return {
    classification: {
      id,
      recordId: row.record_id,
      sequence: row.sequence,
      contentDigest: row.content_digest,
      recordedAt: row.recorded_at.toISOString(),
    },
  };
}

interface DisclosedClassification {
  id: string;
  sequence: number;
  content: { form: ReportFormVersionRef; classifications: string[]; note?: string };
  content_digest: string;
  actor_id: string;
  recorded_at: Date;
}

/** How the form in force words each classification id, and whether it still offers it. */
function wordsInForce(form: AdoptedReportForm | null): (id: string) => { id: string; label: string; offered: boolean } {
  const listed = new Map(form?.body.classifications.map((entry) => [entry.id, entry]));
  return (id) => {
    const entry = listed.get(id);
    return { id, label: entry?.label ?? id, offered: Boolean(entry && !entry.retired) };
  };
}

/**
 * A report's classification records, newest first, as the database function discloses them to a person holding
 * sms:report:read: each one shown is retained as a disclosure. The caller has checked the capability.
 */
export async function reportClassifications(
  client: PoolClient,
  principal: AuthContext,
  recordId: string,
): Promise<ReportClassification[]> {
  requireReportReader(principal, 'Reading a report’s classification needs permission to read safety reports');
  const disclosed = (
    await client.query<DisclosedClassification>('SELECT * FROM ledger_report_classifications($1)', [recordId])
  ).rows;
  if (!disclosed.length) return [];
  const words = wordsInForce(await adoptedReportForm(client, principal.tenantId));
  const names = new Map(
    (
      await client.query<{ id: string; name: string }>(
        'SELECT id,name FROM principals WHERE tenant_id=$1 AND id=ANY($2)',
        [principal.tenantId, [...new Set(disclosed.map((row) => row.actor_id))]],
      )
    ).rows.map((row) => [row.id, row.name]),
  );
  return disclosed.map((row) => ({
    id: row.id,
    sequence: row.sequence,
    classifications: row.content.classifications.map(words),
    note: row.content.note ?? null,
    form: row.content.form,
    contentDigest: row.content_digest,
    recordedBy: { id: row.actor_id, name: names.get(row.actor_id) ?? row.actor_id },
    recordedAt: row.recorded_at.toISOString(),
  }));
}

/**
 * The Safety home's part: how many reports no classification marks, to a person who reads reports; to anyone else, a
 * service that holds the capability included, that the part is not theirs to read. It reads only that a classification record names something, never what.
 */
export async function reportsToClassify(client: PoolClient, principal: AuthContext): Promise<ReportsToClassify> {
  // Only a person reads safety reports: a service that holds the capability is told no number either.
  if (!principal.capabilities.includes(READ_REPORTS) || principal.kind !== 'human')
    return { readable: false, capability: READ_REPORTS };
  const form = await adoptedReportForm(client, principal.tenantId);
  const counted = await client.query<{ unclassified: number }>(
    `SELECT count(*)::int AS unclassified FROM sms_records r WHERE r.tenant_id=$1 AND r.kind='report'
     AND NOT COALESCE((SELECT c.names_any FROM safety_report_classifications c
      WHERE c.tenant_id=r.tenant_id AND c.record_id=r.id ORDER BY c.sequence DESC LIMIT 1),false)`,
    [principal.tenantId],
  );
  return {
    readable: true,
    listInForce: Boolean(form && offeredClassifications(form.body).length),
    unclassified: counted.rows[0]!.unclassified,
  };
}

interface CountRow {
  month: string;
  classification: string | null;
  unclassified: boolean;
  reports: number;
}

/**
 * GET /v1/reports/safety-reports: reports by classification and by the month each was received. Read only by a person
 * holding sms:report:read, through the database function, which retains the reading with the months read.
 */
export async function getSafetyReportCounts(
  client: PoolClient,
  principal: AuthContext,
  query: SafetyReportCountsQuery,
): Promise<SafetyReportCounts> {
  requireReportReader(
    principal,
    'Counts of safety reports by classification are for the people cleared to read safety reports',
  );
  if (Boolean(query.from) !== Boolean(query.until))
    throw new DomainError(400, 'invalid_period', 'Give both the first and the last month, or neither');
  const zoned = (
    await client.query<{ zone: string; month: string; now: Date }>(
      `SELECT z.zone,to_char(clock_timestamp() AT TIME ZONE z.zone,'YYYY-MM') AS month,clock_timestamp() AS now
       FROM (SELECT COALESCE(time_zone,'UTC') AS zone FROM tenants WHERE id=$1) z`,
      [principal.tenantId],
    )
  ).rows[0]!;
  const until = query.until ?? zoned.month;
  const from = query.from ?? monthBefore(until, 11);
  if (until < from) throw new DomainError(400, 'invalid_period', 'The last month comes before the first');
  const months = monthsBetween(from, until);
  if (months.length > REPORT_FORM_LIMITS.countMonths)
    throw new DomainError(
      400,
      'period_too_long',
      `Reports by classification cover at most ${REPORT_FORM_LIMITS.countMonths} months; choose a shorter period`,
    );
  const rows = (
    await client.query<CountRow>(
      `SELECT to_char(month,'YYYY-MM') AS month,classification,unclassified,reports
       FROM ledger_safety_report_counts(($1||'-01')::date,($2||'-01')::date,$3)`,
      [from, until, zoned.zone],
    )
  ).rows;
  const at = new Map(months.map((month, position) => [month, position]));
  const empty = () => months.map(() => 0);
  const reports = empty();
  const unclassified = empty();
  const byClassification = new Map<string, number[]>();
  for (const row of rows) {
    const position = at.get(row.month);
    if (position === undefined) continue;
    if (row.classification === null) (row.unclassified ? unclassified : reports)[position] = row.reports;
    else {
      const counts = byClassification.get(row.classification) ?? empty();
      counts[position] = row.reports;
      byClassification.set(row.classification, counts);
    }
  }
  const form = await adoptedReportForm(client, principal.tenantId);
  const words = wordsInForce(form);
  const order = new Map(form?.body.classifications.map((entry, position) => [entry.id, position]));
  const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
  return {
    period: { from, until, timeZone: zoned.zone },
    months,
    classifications: [...byClassification]
      .map(([id, counts]) => ({ ...words(id), reports: counts, total: sum(counts) }))
      .sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.id.localeCompare(b.id)),
    unclassified,
    reports,
    total: { reports: sum(reports), unclassified: sum(unclassified) },
    computedAt: zoned.now.toISOString(),
  };
}
