import {
  adoptionMode,
  COMING_DUE_LIMITS,
  HOURS_UNIT,
  isCheckedRuleLeaf,
  subjectReferenceKey,
  zonedWallTime,
  type ComingDue,
  type ComingDueItem,
  type ComingDueQuery,
  type ComingDueRule,
  type ComingDueUnknown,
  type NamedSubject,
  type RuleEvaluationRecord,
  type SubjectReference,
} from '@ledger/contracts';
import { DomainError, type AuthContext, type PoolClient } from '@ledger/persistence';
import { findCheckKind, type ComesDue } from './check-kinds.js';
import { organizationTimeZone } from './organization-zone.js';
import { daysBetween, has, notReadable } from './reports.js';
import { adoptionsInEffect } from './rule-evaluations.js';
import { subjectNames } from './subject-names.js';

/**
 * What comes due (docs/design/coming-due.md): the latest result of every rule of the adoptions in effect whose check
 * kind declares what its result says is next due, as a distance by date and by total. Nothing here names a rule, a
 * record type or an interval: the kinds and the adopted rules do. Reads only, under the reader's own scope, with no
 * row or advisory locks; the list is stored nowhere and is not a finding.
 */

type ByDate = NonNullable<ComingDueItem['byDate']>;
type ByTotal = NonNullable<ComingDueItem['byTotal']>;

/** One latest result as the read places it, before its subjects are named. */
export interface DueReading {
  subject: SubjectReference;
  readFor: SubjectReference[];
  rule: ComingDueItem['rule'];
  evaluationId: string;
  evaluatedAt: string;
  reading: string;
  reasonCode: string;
  byDate: ByDate | null;
  byTotal: ByTotal | null;
  passed: boolean;
  /** The observations the total rests on, when one was derived; the read looks up when each is of. */
  basis?: TotalBasis;
}

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

/** The calendar day of an instant in a time zone. */
function dayIn(instant: string, timeZone: string): string {
  return (zonedWallTime(instant, timeZone) ?? instant).slice(0, 10);
}

/** The distance to a due time: its day and the calendar days from today to it, in the organization's time zone. */
export function byDate(dueAt: string, asOf: string, timeZone: string): ByDate {
  const dueOn = dayIn(dueAt, timeZone);
  return {
    dueAt,
    dueOn,
    days: daysBetween(dayIn(asOf, timeZone), dueOn),
    passed: Date.parse(asOf) > Date.parse(dueAt),
  };
}

/** The observations a total rests on: those carrying the opening total, and the later ones read for it. */
export interface TotalBasis {
  opening: string[];
  later: string[];
  /** The kind's own count of the later records it added, where its details hold one. */
  added: number | null;
}

/**
 * The observations a result's total rests on, by the inputs the kind says the total is made of, among the evidence
 * the result recorded. How many were added is the kind's own count: the evidence also names records read and not
 * counted.
 */
export function totalBasis(
  record: Pick<RuleEvaluationRecord, 'inputs' | 'evidence'>,
  from: NonNullable<ComesDue['totalFrom']>,
  added: number | undefined,
): TotalBasis {
  const relied = new Set(record.evidence.map((item) => item.observationId));
  const idsOf = (names: readonly string[]) => [
    ...new Set(
      record.inputs
        .filter((input) => names.includes(input.name))
        .flatMap((input) => input.observationIds)
        .filter((id) => relied.has(id)),
    ),
  ];
  const opening = idsOf([from.opening]);
  // A record read both as the opening and as an addition is the opening.
  return { opening, later: idsOf(from.additions).filter((id) => !opening.includes(id)), added: added ?? null };
}

/** What a total rests on, in time: when its opening total is of, and when the latest later record read for it was. */
export function totalRestsOn(
  basis: TotalBasis,
  timeOf: (observationId: string) => string | undefined,
): ByTotal['restsOn'] {
  const latest = (ids: readonly string[]) =>
    ids
      .flatMap((id) => timeOf(id) ?? [])
      .sort()
      .at(-1) ?? null;
  return { openingAt: latest(basis.opening), added: basis.added, latestAddedAt: latest(basis.later) };
}

function byTotal(due: NonNullable<ComesDue['total']>): ByTotal {
  return {
    due: due.due,
    now: due.now,
    left: due.now === null ? null : round(due.due - due.now),
    passed: due.passed,
    unit: due.unit ?? null,
    describes: due.describes ?? null,
    restsOn: null,
  };
}

/** The subjects a result's reads were about besides its own: the related subjects the rule read for it. */
function readFor(record: RuleEvaluationRecord): SubjectReference[] {
  const own = subjectReferenceKey(record.subject);
  const found = new Map<string, SubjectReference>();
  for (const subject of [
    ...record.inputs.flatMap((input) => input.subject ?? []),
    record.related?.subject ?? [],
  ].flat())
    if (subjectReferenceKey(subject) !== own) found.set(subjectReferenceKey(subject), subject);
  return [...found.values()];
}

/**
 * One latest result as the list reads it, or undefined when it says nothing that comes due: its kind declares
 * nothing, the rule asks nothing about now, the rule does not apply to the subject, or a waiver relieves it.
 */
export function dueReading(record: RuleEvaluationRecord, asOf: string, timeZone: string): DueReading | undefined {
  if (record.applicability === 'not_applicable' || record.outcome === 'not_applicable') return undefined;
  if (record.outcome === 'relieved') return undefined;
  const due = findCheckKind(record.check.kind, record.check.version)?.comesDue?.(record.parameters, {
    ...(record.details ? { details: record.details } : {}),
  });
  if (!due) return undefined;
  const dated = due.dueAt === undefined ? null : byDate(due.dueAt, asOf, timeZone);
  const totalled = due.total ? byTotal(due.total) : null;
  return {
    subject: record.subject,
    readFor: readFor(record),
    rule: { adoptionId: record.adoption.id, packId: record.pack.id, ruleId: record.rule.id },
    evaluationId: record.id,
    evaluatedAt: record.clock.evaluatedAt,
    reading: record.summary,
    reasonCode: record.reasonCode,
    byDate: dated,
    byTotal: totalled,
    passed: Boolean(dated?.passed || totalled?.passed),
    ...(due.total && due.total.now !== null && due.totalFrom
      ? { basis: totalBasis(record, due.totalFrom, due.total.added) }
      : {}),
  };
}

/** A reading that states a due time, or a due total with the total now: something the list can place. */
export function worksOut(reading: DueReading): boolean {
  return reading.byDate !== null || (reading.byTotal !== null && reading.byTotal.left !== null);
}

const idOf = (reading: DueReading) => `${reading.subject.id}\u0000${reading.rule.packId}\u0000${reading.rule.ruleId}`;
const least = (value: number | null | undefined) => value ?? Number.POSITIVE_INFINITY;
const dueTime = (reading: DueReading) => (reading.byDate ? Date.parse(reading.byDate.dueAt) : null);

function tieOrder(left: DueReading, right: DueReading): number {
  return (
    least(dueTime(left)) - least(dueTime(right)) ||
    least(left.byTotal?.left) - least(right.byTotal?.left) ||
    (idOf(left) < idOf(right) ? -1 : idOf(left) > idOf(right) ? 1 : 0)
  );
}

/** Each scale a reading states and its value on it: the due time, and what is left of a total in each unit. */
function scalesOf(reading: DueReading): [scale: string, value: number][] {
  return [
    ...(reading.byDate ? [['date', Date.parse(reading.byDate.dueAt)] as [string, number]] : []),
    ...(reading.byTotal && reading.byTotal.left !== null
      ? [[`total ${reading.byTotal.unit ?? ''}`, reading.byTotal.left] as [string, number]]
      : []),
  ];
}

/**
 * Past due first, then by how soon. Days and a total have no common measure, so each reading is placed on every
 * scale it states (the date, and what is left in each unit), soonest first, and takes its better place.
 */
export function orderByHowSoon<Reading extends DueReading>(readings: readonly Reading[]): Reading[] {
  const coming = readings.filter((reading) => !reading.passed);
  const values = new Map<string, number[]>();
  for (const reading of coming)
    for (const [scale, value] of scalesOf(reading)) values.set(scale, [...(values.get(scale) ?? []), value]);
  for (const [scale, list] of values)
    values.set(
      scale,
      [...new Set(list)].sort((a, b) => a - b),
    );
  const place = (reading: Reading) =>
    Math.min(...scalesOf(reading).map(([scale, value]) => values.get(scale)!.indexOf(value)));
  return [
    ...readings.filter((reading) => reading.passed).sort(tieOrder),
    ...coming.sort((left, right) => place(left) - place(right) || tieOrder(left, right)),
  ];
}

/** Whether the distance filters keep a reading: with none, always; past due, always; else on a scale one speaks of. */
export function withinDistance(reading: DueReading, query: Pick<ComingDueQuery, 'withinDays' | 'withinHours'>) {
  if (query.withinDays === undefined && query.withinHours === undefined) return true;
  if (reading.passed) return true;
  const byDays = query.withinDays !== undefined && reading.byDate !== null && reading.byDate.days <= query.withinDays;
  const total = reading.byTotal;
  const byHours =
    query.withinHours !== undefined &&
    total !== null &&
    total.unit === HOURS_UNIT &&
    total.left !== null &&
    total.left <= query.withinHours;
  return byDays || byHours;
}

/** Whether a reading is the subject's own, or its rule read the subject for it. */
export function aboutSubject(reading: DueReading, id: string | undefined): boolean {
  return id === undefined || reading.subject.id === id || reading.readFor.some((subject) => subject.id === id);
}

/** The rules of the adoptions in effect whose check kind declares what its result says is next due. */
async function dueRules(client: PoolClient, tenantId: string, asOf: string): Promise<ComingDueRule[]> {
  const rules: ComingDueRule[] = [];
  for (const adoption of await adoptionsInEffect(client, tenantId, asOf)) {
    const pack = adoption.record.pack;
    for (const leaf of pack.leaves.filter(isCheckedRuleLeaf)) {
      if (!findCheckKind(leaf.check.kind, leaf.check.version)?.comesDue) continue;
      rules.push({
        adoptionId: adoption.id,
        mode: adoptionMode(adoption.record),
        packId: pack.packId,
        packVersion: pack.version,
        packTitle: pack.title,
        ruleId: leaf.id,
        title: leaf.title,
        subjectKind: leaf.target.subjectKind,
        reference: leaf.source.reference,
        text: leaf.source.text,
      });
    }
  }
  return rules;
}

/** The latest result of each rule for each subject, and for each related subject of a rule that fans out. */
async function latestResults(
  client: PoolClient,
  tenantId: string,
  rules: readonly ComingDueRule[],
): Promise<RuleEvaluationRecord[]> {
  if (!rules.length) return [];
  const rows = await client.query<{ record: RuleEvaluationRecord }>(
    `SELECT DISTINCT ON(e.adoption_id,e.leaf_id,e.subject_key,e.related_key) e.record
     FROM rule_evaluations e
     JOIN unnest($2::text[],$3::text[]) AS r(adoption_id,leaf_id) ON r.adoption_id=e.adoption_id AND r.leaf_id=e.leaf_id
     WHERE e.tenant_id=$1
     ORDER BY e.adoption_id,e.leaf_id,e.subject_key,e.related_key,e.recorded_at DESC,e.id DESC
     LIMIT $4`,
    [tenantId, rules.map((rule) => rule.adoptionId), rules.map((rule) => rule.ruleId), COMING_DUE_LIMITS.results + 1],
  );
  return rows.rows.map((row) => row.record);
}

/** When each observation is of: the start of the time it is about. */
async function observationTimes(
  client: PoolClient,
  tenantId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await client.query<{ id: string; span_start: Date }>(
    'SELECT id,span_start FROM observations WHERE tenant_id=$1 AND id=ANY($2::text[])',
    [tenantId, [...new Set(ids)]],
  );
  return new Map(rows.rows.map((row) => [row.id, row.span_start.toISOString()]));
}

function named<Reading extends DueReading>(reading: Reading, names: ReadonlyMap<string, NamedSubject>) {
  const nameOf = (subject: SubjectReference) =>
    names.get(subjectReferenceKey(subject)) ?? { ...subject, name: subject.id };
  return { subject: nameOf(reading.subject), readFor: reading.readFor.map(nameOf) };
}

function requireRead(principal: AuthContext): void {
  if (!has(principal, 'evidence:read') && !has(principal, 'sms:read'))
    throw new DomainError(403, 'capability_required', 'Reading what comes due requires evidence:read or sms:read');
}

async function comingDueList(
  client: PoolClient,
  tenantId: string,
  query: ComingDueQuery,
  asOf: string,
  timeZone: string,
): Promise<Extract<ComingDue['due'], { readable: true }>> {
  const rules = await dueRules(client, tenantId, asOf);
  const records = await latestResults(client, tenantId, rules);
  const truncated = records.length > COMING_DUE_LIMITS.results;
  const readings = records
    .slice(0, COMING_DUE_LIMITS.results)
    .flatMap((record) => dueReading(record, asOf, timeZone) ?? [])
    .filter((reading) => aboutSubject(reading, query.subject));
  const placed = readings.filter(worksOut);
  const kept = orderByHowSoon(placed.filter((reading) => withinDistance(reading, query)));
  const unknown = readings.filter((reading) => !worksOut(reading)).sort(tieOrder);
  const names = await subjectNames(
    client,
    tenantId,
    [...kept, ...unknown].flatMap((reading) => [reading.subject, ...reading.readFor]),
  );
  const times = await observationTimes(
    client,
    tenantId,
    kept.flatMap((reading) => [...(reading.basis?.opening ?? []), ...(reading.basis?.later ?? [])]),
  );
  const common = (reading: DueReading) => ({
    ...named(reading, names),
    rule: reading.rule,
    evaluationId: reading.evaluationId,
    evaluatedAt: reading.evaluatedAt,
    reading: reading.reading,
  });
  return {
    readable: true,
    rules,
    items: kept.map((reading): ComingDueItem => ({
      ...common(reading),
      byDate: reading.byDate,
      byTotal:
        reading.byTotal && reading.basis
          ? { ...reading.byTotal, restsOn: totalRestsOn(reading.basis, (id) => times.get(id)) }
          : reading.byTotal,
      passed: reading.passed,
    })),
    notWorkedOut: unknown.map((reading): ComingDueUnknown => ({ ...common(reading), reasonCode: reading.reasonCode })),
    leftOut: placed.length - kept.length,
    truncated,
  };
}

/** GET /v1/coming-due: what comes due, from the latest result of each adopted rule that states a due time or total. */
export async function getComingDue(
  client: PoolClient,
  principal: AuthContext,
  query: ComingDueQuery,
): Promise<ComingDue> {
  requireRead(principal);
  const asOf = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now.toISOString();
  const timeZone = await organizationTimeZone(client, principal.tenantId);
  return {
    asOf,
    today: dayIn(asOf, timeZone),
    timeZone,
    filters: {
      withinDays: query.withinDays ?? null,
      withinHours: query.withinHours ?? null,
      subject: query.subject ?? null,
    },
    due: has(principal, 'evidence:read')
      ? await comingDueList(client, principal.tenantId, query, asOf, timeZone)
      : notReadable('evidence:read'),
  };
}
