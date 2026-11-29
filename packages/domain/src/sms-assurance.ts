import {
  assuranceBodyProblems,
  assuranceQuestions,
  assuranceTypes,
  type AssuranceAction,
  type AssuranceBody,
  type AssuranceCheckResult,
  type SmsActionCheckOutcome,
  type SmsActionCloseOutcome,
  type SmsAssuranceActionDue,
  type SmsAssuranceEarlierAnswers,
  type SmsAssuranceSignOutcome,
  type SmsAssuranceSummary,
  type SmsAssuranceView,
  type SmsDecisionRecord,
  type SmsLink,
  type SmsPersonRef,
  type SmsRecordDraft,
} from '@ledger/contracts';
import { canonicalDigest } from '@ledger/integrity';
import { DomainError, type AuthContext, type PoolClient } from '@ledger/persistence';
import type { SmsRecordRow } from './sms-envelope.js';
import { requireQuestionList } from './question-lists.js';

// Safety assurance records (docs/design/assurance-records.md). An action is set when a version listing it is signed,
// and closed by an `action.close` decision. Days are the organization's own: an action is overdue from the start of
// the day after it is due, in the organization's time zone.

/** The organization's current day and time zone. */
export async function organizationDay(
  client: PoolClient,
  tenantId: string,
): Promise<{ today: string; timeZone: string }> {
  const row = (
    await client.query<{ today: string; time_zone: string }>(
      `SELECT to_char(clock_timestamp() AT TIME ZONE time_zone,'YYYY-MM-DD') AS today,time_zone FROM tenants WHERE id=$1`,
      [tenantId],
    )
  ).rows[0];
  return row
    ? { today: row.today, timeZone: row.time_zone }
    : { today: new Date().toISOString().slice(0, 10), timeZone: 'UTC' };
}

/** The instant a day starts in a time zone, as ISO. */
export async function dayStart(client: PoolClient, day: string, timeZone: string, addDays = 0): Promise<string> {
  const row = (
    await client.query<{ at: Date }>('SELECT (($1::date + $3::int)::timestamp AT TIME ZONE $2) AS at', [
      day,
      timeZone,
      addDays,
    ])
  ).rows[0]!;
  return row.at.toISOString();
}

async function requireActionOwners(client: PoolClient, tenantId: string, actions: AssuranceAction[]): Promise<void> {
  const ids = [
    ...new Set(actions.flatMap((action) => [action.ownerId, ...(action.checkOwnerId ? [action.checkOwnerId] : [])])),
  ].sort();
  if (!ids.length) return;
  const found = await client.query<{ id: string }>(
    "SELECT id FROM principals WHERE tenant_id=$1 AND id=ANY($2) AND active AND kind='human'",
    [tenantId, ids],
  );
  const active = new Set(found.rows.map((row) => row.id));
  const missing = actions.find((action) => !active.has(action.ownerId));
  if (missing)
    throw new DomainError(
      400,
      'action_owner_unavailable',
      `The owner of action ${missing.id} must be an active person in your organization`,
    );
  const unchecked = actions.find((action) => action.checkOwnerId && !active.has(action.checkOwnerId));
  if (unchecked)
    throw new DomainError(
      400,
      'action_owner_unavailable',
      `The person who checks the effect of action ${unchecked.id} must be an active person in your organization`,
    );
}

/**
 * Checks an assurance draft and returns its links with a derived-from link to the report an investigation started
 * from. A revision keeps the type, and every closed action exactly as it was closed. Other kinds pass unchanged.
 */
export async function requireAssuranceDraft(
  client: PoolClient,
  tenantId: string,
  draft: SmsRecordDraft,
  previous?: { record: SmsRecordRow; body: AssuranceBody },
): Promise<SmsLink[] | undefined> {
  if (draft.kind !== 'assurance') return undefined;
  const body = draft.body;
  const { today } = await organizationDay(client, tenantId);
  const problems = assuranceBodyProblems(body, today);
  if (problems.length) throw new DomainError(400, 'invalid_assurance_record', problems[0]!, { problems });
  if (previous && previous.body.assuranceType !== body.assuranceType)
    throw new DomainError(400, 'assurance_type_fixed', 'A safety assurance record keeps the type it was opened with');
  if (previous) {
    const closed = await closedActions(client, tenantId, previous.record.id);
    for (const [id, closing] of closed) {
      const kept = body.actions.find((action) => action.id === id);
      const was = closedActionFacts(closing);
      if (!kept || canonicalDigest(actionFacts(kept)) !== canonicalDigest(was))
        throw new DomainError(400, 'closed_action_changed', `Action ${id} is closed; keep it as it was closed`);
    }
  }
  await requireActionOwners(client, tenantId, body.actions);
  await requireQuestionList(client, tenantId, body, previous?.body);
  if (!body.fromReport) return draft.links;
  const report = (
    await client.query<{ kind: string }>('SELECT kind FROM sms_records WHERE tenant_id=$1 AND id=$2', [
      tenantId,
      body.fromReport,
    ])
  ).rows[0];
  if (report?.kind !== 'report')
    throw new DomainError(400, 'report_unavailable', 'The safety report was not found in your organization');
  const derived: SmsLink = { relation: 'derived_from', target: { kind: 'sms_record', id: body.fromReport } };
  const links = draft.links ?? [];
  return links.some((link) => link.target.kind === 'sms_record' && link.target.id === body.fromReport)
    ? links
    : [...links, derived];
}

function actionFacts(action: AssuranceAction): SmsActionCloseOutcome['action'] {
  return {
    what: action.what,
    ownerId: action.ownerId,
    dueOn: action.dueOn,
    findingId: action.findingId ?? null,
    causeId: action.causeId ?? null,
    checkBy: action.checkBy ?? null,
    checkOwnerId: action.checkOwnerId ?? null,
    followsActionId: action.followsActionId ?? null,
  };
}

/** The action a closing kept. A closing recorded before actions could name a cause names none. */
function closedActionFacts(closing: SmsDecisionRecord): SmsActionCloseOutcome['action'] {
  const kept = (closing.outcome as SmsActionCloseOutcome).action;
  return {
    ...kept,
    causeId: kept.causeId ?? null,
    checkBy: kept.checkBy ?? null,
    checkOwnerId: kept.checkOwnerId ?? null,
    followsActionId: kept.followsActionId ?? null,
  };
}

/** The checks of each closed action's effect, by action id, oldest first. */
export async function actionChecks(
  client: PoolClient,
  tenantId: string,
  recordId: string,
): Promise<Map<string, SmsDecisionRecord[]>> {
  const checks = new Map<string, SmsDecisionRecord[]>();
  for (const decision of await decisionsOf(client, tenantId, recordId, 'action.check')) {
    const { actionId } = decision.outcome as SmsActionCheckOutcome;
    checks.set(actionId, [...(checks.get(actionId) ?? []), decision]);
  }
  return checks;
}

/**
 * Where the check of a closed action's effect stands: settled by a check that said it had the effect or had not, or
 * still to be made, by the day the latest "could not be told yet" names, else the day the action states, else no day.
 */
export function checkStanding(
  action: Pick<SmsActionCloseOutcome['action'], 'checkBy'>,
  checks: readonly SmsDecisionRecord[],
): { settled: 'effective' | 'not_effective' | null; dueOn: string | null } {
  const latest = checks.at(-1)?.outcome as SmsActionCheckOutcome | undefined;
  if (latest && latest.result !== 'not_yet') return { settled: latest.result, dueOn: null };
  return { settled: null, dueOn: latest?.lookAgainOn ?? action.checkBy };
}

async function decisionsOf(client: PoolClient, tenantId: string, recordId: string, kind: string) {
  return (
    await client.query<{ record: SmsDecisionRecord }>(
      `SELECT record FROM decisions WHERE tenant_id=$1 AND subject_id=$2 AND kind=$3
       AND record->>'version'='sms.decision.1' ORDER BY accepted_revision`,
      [tenantId, recordId, kind],
    )
  ).rows.map((row) => row.record);
}

/** The closing decision of each closed action, by action id. */
export async function closedActions(
  client: PoolClient,
  tenantId: string,
  recordId: string,
): Promise<Map<string, SmsDecisionRecord>> {
  const closes = await decisionsOf(client, tenantId, recordId, 'action.close');
  return new Map(closes.map((decision) => [(decision.outcome as SmsActionCloseOutcome).actionId, decision]));
}

/** A signed version of an assurance record: what its signature set. */
export interface SignedVersion {
  decisionId: string;
  versionNumber: number;
  bodyDigest: string;
  signedAt: string;
  body: AssuranceBody;
}

export async function signedVersions(client: PoolClient, tenantId: string, recordId: string): Promise<SignedVersion[]> {
  const signs = await decisionsOf(client, tenantId, recordId, 'assurance.sign');
  if (!signs.length) return [];
  const bodies = await client.query<{ version_number: number; body: AssuranceBody }>(
    'SELECT version_number,body FROM sms_record_versions WHERE tenant_id=$1 AND record_id=$2',
    [tenantId, recordId],
  );
  const byNumber = new Map(bodies.rows.map((row) => [row.version_number, row.body]));
  return signs.map((decision) => {
    const { assurance } = decision.outcome as SmsAssuranceSignOutcome;
    return {
      decisionId: decision.id,
      versionNumber: assurance.versionNumber,
      bodyDigest: assurance.bodyDigest,
      signedAt: decision.recordedAt,
      body: byNumber.get(assurance.versionNumber)!,
    };
  });
}

/** An action that a signature set, as it stands. */
export interface SettledAction {
  action: SmsActionCloseOutcome['action'] & { id: string };
  setIn: { versionNumber: number; bodyDigest: string };
  setAt: string;
  closed: SmsDecisionRecord | null;
  /** The checks of its effect recorded after it was closed, oldest first. */
  checks: SmsDecisionRecord[];
}

/**
 * The actions set by signatures, oldest signature first: each is set by the first signed version listing it and
 * stands as the latest signed version holds it. One a later signed version no longer lists is gone, unless it was
 * closed; a closed one stands as it was closed.
 */
export function settledActions(
  signed: SignedVersion[],
  closes: Map<string, SmsDecisionRecord>,
  checks: Map<string, SmsDecisionRecord[]> = new Map(),
): SettledAction[] {
  const first = new Map<string, SignedVersion>();
  for (const version of signed)
    for (const action of version.body.actions) if (!first.has(action.id)) first.set(action.id, version);
  const latest = signed.at(-1);
  const settled: SettledAction[] = [];
  for (const [id, setBy] of first) {
    const closing = closes.get(id) ?? null;
    const current = latest?.body.actions.find((action) => action.id === id);
    if (!closing && !current) continue;
    const facts = closing ? closedActionFacts(closing) : actionFacts(current!);
    settled.push({
      action: { id, ...facts },
      setIn: closing
        ? (closing.outcome as SmsActionCloseOutcome).setIn
        : { versionNumber: setBy.versionNumber, bodyDigest: setBy.bodyDigest },
      setAt: setBy.signedAt,
      closed: closing,
      checks: closing ? (checks.get(id) ?? []) : [],
    });
  }
  return settled;
}

/** What closing an action records: the action as the latest signature set it. */
export async function prepareActionClose(
  client: PoolClient,
  actor: AuthContext,
  record: SmsRecordRow,
  actionId: string,
): Promise<SmsActionCloseOutcome> {
  if (record.kind !== 'assurance')
    throw new DomainError(400, 'unsupported_decision', 'Only a safety assurance record has actions');
  const signed = await signedVersions(client, record.tenant_id, record.id);
  const closes = await closedActions(client, record.tenant_id, record.id);
  if (closes.has(actionId)) throw new DomainError(409, 'action_closed', `Action ${actionId} is already closed`);
  const settled = settledActions(signed, closes).find((entry) => entry.action.id === actionId);
  if (!settled)
    throw new DomainError(
      409,
      'action_not_set',
      `Action ${actionId} is not set: it is set when a version listing it is signed`,
    );
  if (actor.id !== settled.action.ownerId && actor.id !== record.owner_id)
    throw new DomainError(403, 'owner_required', 'Only the action’s owner or the record’s owner closes it');
  const { id, ...action } = settled.action;
  return { actionId: id, action, setIn: settled.setIn };
}

/**
 * What a check of a closed action records. The action is closed and no check has yet said whether it worked; the day
 * the person looked is not in the future; "could not be told yet" names a later day to look again, and only it does.
 */
export async function prepareActionCheck(
  client: PoolClient,
  actor: AuthContext,
  record: SmsRecordRow,
  decision: { actionId: string; checkedOn: string; result: AssuranceCheckResult; lookAgainOn?: string },
): Promise<SmsActionCheckOutcome> {
  if (record.kind !== 'assurance')
    throw new DomainError(400, 'unsupported_decision', 'Only a safety assurance record has actions');
  const settled = settledActions(
    await signedVersions(client, record.tenant_id, record.id),
    await closedActions(client, record.tenant_id, record.id),
    await actionChecks(client, record.tenant_id, record.id),
  ).find((entry) => entry.action.id === decision.actionId);
  if (!settled?.closed)
    throw new DomainError(
      409,
      'action_not_closed',
      `Action ${decision.actionId} is not closed: its effect is checked after it is closed`,
    );
  if (checkStanding(settled.action, settled.checks).settled)
    throw new DomainError(
      409,
      'action_checked',
      `A check of action ${decision.actionId} already says whether it had its effect; a further action is a new version of the record`,
    );
  if (![settled.action.ownerId, settled.action.checkOwnerId, record.owner_id].includes(actor.id))
    throw new DomainError(
      403,
      'owner_required',
      'The action’s owner, the person it names to check its effect, or the record’s owner records the check',
    );
  const { today } = await organizationDay(client, record.tenant_id);
  if (decision.checkedOn > today)
    throw new DomainError(400, 'invalid_action_check', 'The day you looked cannot be in the future');
  if (decision.result === 'not_yet' && (!decision.lookAgainOn || decision.lookAgainOn <= decision.checkedOn))
    throw new DomainError(400, 'invalid_action_check', 'Give the day to look again, after the day you looked');
  if (decision.result !== 'not_yet' && decision.lookAgainOn)
    throw new DomainError(
      400,
      'invalid_action_check',
      'A day to look again goes only with a check that could not tell yet',
    );
  return {
    actionId: decision.actionId,
    closingId: settled.closed.id,
    checkedOn: decision.checkedOn,
    result: decision.result,
    lookAgainOn: decision.lookAgainOn ?? null,
  };
}

interface ActionRow {
  record_id: string;
  title: string;
  owner_id: string;
}

async function names(client: PoolClient, tenantId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await client.query<{ id: string; name: string }>(
    'SELECT id,name FROM principals WHERE tenant_id=$1 AND id=ANY($2)',
    [tenantId, [...new Set(ids)]],
  );
  return new Map(rows.rows.map((row) => [row.id, row.name]));
}

const person = (directory: Map<string, string>, id: string): SmsPersonRef => ({ id, name: directory.get(id) ?? id });

/** An assurance record's actions and the hazards opened from it, as its page shows them. */
export async function assuranceView(
  client: PoolClient,
  principal: AuthContext,
  record: SmsRecordRow,
  current: AssuranceBody,
): Promise<SmsAssuranceView> {
  const signed = await signedVersions(client, record.tenant_id, record.id);
  const settled = settledActions(
    signed,
    await closedActions(client, record.tenant_id, record.id),
    await actionChecks(client, record.tenant_id, record.id),
  );
  const { today } = await organizationDay(client, record.tenant_id);
  const signedNow = record.status === 'signed';
  const proposed = signedNow
    ? []
    : current.actions.filter((action) => !settled.some((entry) => entry.action.id === action.id));
  const directory = await names(client, record.tenant_id, [
    ...settled.flatMap((entry) => [
      entry.action.ownerId,
      ...(entry.action.checkOwnerId ? [entry.action.checkOwnerId] : []),
      ...(entry.closed ? [entry.closed.actor.principalId] : []),
      ...entry.checks.map((check) => check.actor.principalId),
    ]),
    ...proposed.flatMap((action) => [action.ownerId, ...(action.checkOwnerId ? [action.checkOwnerId] : [])]),
  ]);
  const mayDecide = principal.capabilities.includes('sms:write') && principal.capabilities.includes('decision:write');
  const canCheck = (entry: SettledAction) =>
    !entry.closed
      ? { available: false, reason: 'An action’s effect is checked after it is closed.' }
      : checkStanding(entry.action, entry.checks).settled
        ? { available: false, reason: 'A check already says whether this action had its effect.' }
        : !mayDecide
          ? {
              available: false,
              reason: 'Recording a check needs permission to edit safety records and record decisions.',
            }
          : ![entry.action.ownerId, entry.action.checkOwnerId, record.owner_id].includes(principal.id)
            ? {
                available: false,
                reason: 'The action’s owner, the person it names to check, or the record’s owner records the check.',
              }
            : { available: true };
  const checkDue = (entry: SettledAction) => {
    const on = entry.closed ? checkStanding(entry.action, entry.checks).dueOn : null;
    return on ? { on, overdue: on < today } : null;
  };
  const canClose = (ownerId: string) =>
    !principal.capabilities.includes('sms:write') || !principal.capabilities.includes('decision:write')
      ? { available: false, reason: 'Closing an action needs permission to edit safety records and record decisions.' }
      : principal.id !== ownerId && principal.id !== record.owner_id
        ? { available: false, reason: 'The action’s owner or the record’s owner closes it.' }
        : { available: true };
  const hazards = await client.query<{
    origin: { item: SmsAssuranceView['hazards'][number]['item'] };
    id: string;
    title: string;
    status: string;
  }>(
    `SELECT o.origin,r.id,r.title,r.status FROM sms_hazard_origins o
     JOIN sms_records r ON r.tenant_id=o.tenant_id AND r.id=o.record_id
     WHERE o.tenant_id=$1 AND o.assurance_record_id=$2 ORDER BY o.recorded_at,o.id`,
    [record.tenant_id, record.id],
  );
  return {
    assuranceType: current.assuranceType,
    signedVersion: signed.at(-1)?.versionNumber ?? null,
    actions: [
      ...settled.map((entry) => ({
        id: entry.action.id,
        what: entry.action.what,
        owner: person(directory, entry.action.ownerId),
        dueOn: entry.action.dueOn,
        findingId: entry.action.findingId,
        causeId: entry.action.causeId,
        state: entry.closed ? ('closed' as const) : ('open' as const),
        overdue: !entry.closed && entry.action.dueOn < today,
        setIn: entry.setIn.versionNumber,
        closed: entry.closed
          ? {
              decisionId: entry.closed.id,
              by: person(directory, entry.closed.actor.principalId),
              at: entry.closed.recordedAt,
              note: entry.closed.note,
            }
          : null,
        close: entry.closed ? { available: false, reason: 'This action is closed.' } : canClose(entry.action.ownerId),
        checkBy: entry.action.checkBy,
        checkOwner: person(directory, entry.action.checkOwnerId ?? entry.action.ownerId),
        followsActionId: entry.action.followsActionId,
        checks: entry.checks.map((check) => {
          const outcome = check.outcome as SmsActionCheckOutcome;
          return {
            decisionId: check.id,
            by: person(directory, check.actor.principalId),
            at: check.recordedAt,
            checkedOn: outcome.checkedOn,
            result: outcome.result,
            lookAgainOn: outcome.lookAgainOn,
            note: check.note,
          };
        }),
        checkDue: checkDue(entry),
        check: canCheck(entry),
      })),
      ...proposed.map((action) => ({
        id: action.id,
        what: action.what,
        owner: person(directory, action.ownerId),
        dueOn: action.dueOn,
        findingId: action.findingId ?? null,
        causeId: action.causeId ?? null,
        state: 'proposed' as const,
        overdue: false,
        setIn: null,
        closed: null,
        close: { available: false, reason: 'An action is set when a version listing it is signed.' },
        checkBy: action.checkBy ?? null,
        checkOwner: person(directory, action.checkOwnerId ?? action.ownerId),
        followsActionId: action.followsActionId ?? null,
        checks: [],
        checkDue: null,
        check: { available: false, reason: 'An action’s effect is checked after it is closed.' },
      })),
    ],
    hazards: hazards.rows.map((row) => ({
      item: row.origin.item,
      record: { id: row.id, title: row.title, status: row.status },
    })),
    ...(current.questionList ? { earlierFromList: await earlierFromList(client, record, current) } : {}),
  };
}

/** The other records run from a list of the same id, performed no later than this one, the latest first. */
async function earlierFromList(
  client: PoolClient,
  record: SmsRecordRow,
  current: AssuranceBody,
): Promise<SmsAssuranceEarlierAnswers[]> {
  const rows = await client.query<{ id: string; title: string; status: string; opened_at: Date; body: AssuranceBody }>(
    `SELECT r.id,r.title,r.status,r.opened_at,v.body FROM sms_records r
     JOIN sms_record_versions v ON v.tenant_id=r.tenant_id AND v.record_id=r.id AND v.version_number=r.version_number
     WHERE r.tenant_id=$1 AND r.kind='assurance' AND r.id<>$2 AND v.body#>>'{questionList,id}'=$3
     ORDER BY v.body->>'performedOn' DESC,r.opened_at DESC,r.id`,
    [record.tenant_id, record.id, current.questionList!.id],
  );
  return rows.rows
    .filter(
      (row) =>
        row.body.performedOn < current.performedOn ||
        (row.body.performedOn === current.performedOn && row.opened_at < record.opened_at),
    )
    .map((row) => ({
      record: { id: row.id, title: row.title, status: row.status },
      performedOn: row.body.performedOn,
      listVersion: row.body.questionList!.version,
      answers: Object.fromEntries(
        assuranceQuestions(row.body).map((question) => [question.id, question.answer ?? null]),
      ),
    }));
}

/** The type and the open and overdue action counts of each assurance record, by record id. */
export async function assuranceSummaries(
  client: PoolClient,
  tenantId: string,
  ids: string[],
): Promise<Map<string, SmsAssuranceSummary>> {
  if (!ids.length) return new Map();
  const { today } = await organizationDay(client, tenantId);
  const bodies = await client.query<{ id: string; body: AssuranceBody }>(
    `SELECT r.id,v.body FROM sms_records r
     JOIN sms_record_versions v ON v.tenant_id=r.tenant_id AND v.record_id=r.id AND v.version_number=r.version_number
     WHERE r.tenant_id=$1 AND r.id=ANY($2) AND r.kind='assurance'`,
    [tenantId, ids],
  );
  const summaries = new Map<string, SmsAssuranceSummary>();
  for (const record of bodies.rows) {
    const open = settledActions(
      await signedVersions(client, tenantId, record.id),
      await closedActions(client, tenantId, record.id),
    ).filter((entry) => !entry.closed);
    summaries.set(record.id, {
      assuranceType: record.body.assuranceType,
      openActions: open.length,
      overdueActions: open.filter((entry) => entry.action.dueOn < today).length,
    });
  }
  return summaries;
}

/** An open action with what a person needs to find it. */
export interface OpenAction extends SmsAssuranceActionDue {
  owner: SmsPersonRef;
}

/**
 * The open actions due within `days` days of `today` or overdue, grouped by owner: owners with an overdue action
 * first, then by their earliest due date and name; each owner's actions by due date.
 */
export function actionsDueByOwner(
  actions: OpenAction[],
  today: string,
  days = 30,
): { owner: SmsPersonRef; actions: SmsAssuranceActionDue[] }[] {
  const horizon = new Date(`${today}T00:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + days);
  const until = horizon.toISOString().slice(0, 10);
  const groups = new Map<string, { owner: SmsPersonRef; actions: SmsAssuranceActionDue[] }>();
  const due = actions
    .filter((action) => action.dueOn <= until)
    .sort((a, b) => (a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : a.recordTitle.localeCompare(b.recordTitle)));
  for (const { owner, ...action } of due) {
    const group = groups.get(owner.id) ?? { owner, actions: [] };
    group.actions.push({ ...action, overdue: action.dueOn < today });
    groups.set(owner.id, group);
  }
  return [...groups.values()].sort((a, b) => {
    const late = Number(b.actions[0]!.overdue) - Number(a.actions[0]!.overdue);
    if (late) return late;
    const first = a.actions[0]!.dueOn.localeCompare(b.actions[0]!.dueOn);
    return first || a.owner.name.localeCompare(b.owner.name);
  });
}

/** An open action of a signed assurance record, with its record as a notice names it. */
export interface OpenAssuranceAction extends Omit<OpenAction, 'owner'> {
  ownerId: string;
  record: { id: string; kind: string; title: string; reference: string | null; confidentiality: string };
}

/** Every open action of the organization's signed assurance records. */
export async function openAssuranceActions(client: PoolClient, tenantId: string): Promise<OpenAssuranceAction[]> {
  return (await signedAssuranceActions(client, tenantId))
    .filter((action) => action.open)
    .map(({ open: _open, ...action }) => action);
}

/**
 * Every action a signature set: the open ones with their due day, and the closed ones whose effect is still to be
 * checked by a day, with that day as `dueOn` and the person who checks as the owner.
 */
async function signedAssuranceActions(
  client: PoolClient,
  tenantId: string,
): Promise<(OpenAssuranceAction & { open: boolean })[]> {
  const records = await client.query<
    ActionRow & { body: AssuranceBody; reference: string | null; confidentiality: string }
  >(
    `SELECT r.id AS record_id,r.title,r.owner_id,r.reference,r.confidentiality,v.body FROM sms_records r
     JOIN sms_record_versions v ON v.tenant_id=r.tenant_id AND v.record_id=r.id AND v.version_number=r.version_number
     WHERE r.tenant_id=$1 AND r.kind='assurance'
       AND EXISTS(SELECT 1 FROM decisions d WHERE d.tenant_id=r.tenant_id AND d.subject_id=r.id AND d.kind='assurance.sign')`,
    [tenantId],
  );
  const open: (OpenAssuranceAction & { open: boolean })[] = [];
  for (const record of records.rows) {
    const settled = settledActions(
      await signedVersions(client, tenantId, record.record_id),
      await closedActions(client, tenantId, record.record_id),
      await actionChecks(client, tenantId, record.record_id),
    );
    for (const entry of settled) {
      const checkOn = entry.closed ? checkStanding(entry.action, entry.checks).dueOn : null;
      if (entry.closed && !checkOn) continue;
      open.push({
        open: !entry.closed,
        recordId: record.record_id,
        recordTitle: record.title,
        assuranceType: record.body.assuranceType,
        actionId: entry.action.id,
        what: entry.action.what,
        dueOn: checkOn ?? entry.action.dueOn,
        overdue: false,
        ownerId: entry.closed ? (entry.action.checkOwnerId ?? entry.action.ownerId) : entry.action.ownerId,
        record: {
          id: record.record_id,
          kind: 'assurance',
          title: record.title,
          reference: record.reference,
          confidentiality: record.confidentiality,
        },
      });
    }
  }
  return open;
}

/** The Safety home's lists: open actions, and checks of closed actions' effect, due within 30 days or overdue. */
export async function assuranceWorkDue(
  client: PoolClient,
  tenantId: string,
): Promise<Record<'actions' | 'checks', { owner: SmsPersonRef; actions: SmsAssuranceActionDue[] }[]>> {
  const all = await signedAssuranceActions(client, tenantId);
  const directory = await names(
    client,
    tenantId,
    all.map((action) => action.ownerId),
  );
  const { today } = await organizationDay(client, tenantId);
  const byOwner = (open: boolean) =>
    actionsDueByOwner(
      all
        .filter((action) => action.open === open)
        .map(({ ownerId, record: _record, open: _open, ...action }) => ({
          ...action,
          owner: person(directory, ownerId),
        })),
      today,
    );
  return { actions: byOwner(true), checks: byOwner(false) };
}

/** The plain words for an assurance record's type. */
export function assuranceTitle(body: AssuranceBody): string {
  return assuranceTypes[body.assuranceType].title;
}
