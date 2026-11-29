import {
  INDICATOR_LEVEL_LIMITS,
  type ControlIndicatorResultRecord,
  type IndicatorAtAlert,
  type IndicatorDefinition,
  type IndicatorLevelComparison,
  type IndicatorLevels,
  type IndicatorLevelsList,
  type IndicatorLevelsSet,
  type IndicatorLevelsSetResponse,
  type IndicatorNotCompared,
  type IndicatorResult,
  type IndicatorTargetStanding,
  type IndicatorWorse,
} from '@ledger/contracts';
import { appendEvent, DomainError, idempotent, type AuthContext, type PoolClient } from '@ledger/persistence';
import { compare, parseDecimal, rational, type Rational } from './indicator-arithmetic.js';
import { findExposureKind } from './indicator-exposure-kinds.js';
import { pluralWords } from './indicator-wording.js';
import { findIndicatorDefinition } from './indicators.js';
import { noticeDay, noticeKey, noticeWindowDays } from './notice-content.js';
import { noticePath, queueNotices } from './notices.js';

/**
 * A target and an alert level an organization sets for an indicator (docs/design/indicator-levels.md). Levels are rows
 * that are never changed, in force from a day. A recorded result is compared with them once, in the transaction that
 * records it; the comparison is kept and never worked out again.
 */

interface LevelsRow {
  id: string;
  definition_id: string;
  definition_version: number;
  in_force_from: string;
  target: string | null;
  alert_level: string | null;
  least_exposure: string | null;
  worse: IndicatorWorse;
  unit_per: number;
  unit_label: string;
  exposure_unit: string;
  tell: string[];
  reason: string;
  actor_id: string;
  actor_name: string;
  recorded_at: Date;
}
const levelsSql = `SELECT l.id,l.definition_id,l.definition_version,to_char(l.in_force_from,'YYYY-MM-DD') AS in_force_from,
  l.target,l.alert_level,l.least_exposure,l.worse,l.unit_per,l.unit_label,l.exposure_unit,l.tell,l.reason,l.actor_id,
  p.name AS actor_name,l.recorded_at
 FROM indicator_levels l JOIN principals p ON p.tenant_id=l.tenant_id AND p.id=l.actor_id`;
/** Of two settings for one day, the one recorded later is the one in force. */
const newestFirst = 'l.in_force_from DESC,l.recorded_at DESC,l.id DESC';

/** The direction a definition states, or higher when it states none: it counts events against exposure. */
export function indicatorWorse(definition: Pick<IndicatorDefinition, 'worse'>): IndicatorWorse {
  return definition.worse ?? 'higher';
}

/** What an indicator's exposure is counted in, in words, such as flights. */
export function exposureUnitWords(definition: Pick<IndicatorDefinition, 'exposure'>): string {
  const kind = findExposureKind(definition.exposure.kind, definition.exposure.version);
  return kind?.wording?.unit.other ?? kind?.unit.replaceAll('_', ' ') ?? 'exposure';
}

/** The advisory lock both setting levels and recording a result take, so results agree on which came before. */
export async function lockIndicatorLevels(
  client: PoolClient,
  tenantId: string,
  indicatorId: string,
  version: number,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `indicator-levels|${tenantId}|${indicatorId}@${version}`,
  ]);
}

async function peopleNames(client: PoolClient, tenantId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await client.query<{ id: string; name: string }>(
    'SELECT id,name FROM principals WHERE tenant_id=$1 AND id=ANY($2::text[])',
    [tenantId, ids],
  );
  return new Map(rows.rows.map((row) => [row.id, row.name]));
}

function levelsOf(row: LevelsRow, names: Map<string, string>): IndicatorLevels {
  return {
    id: row.id,
    definition: { id: row.definition_id, version: row.definition_version },
    inForceFrom: row.in_force_from,
    target: row.target,
    alertLevel: row.alert_level,
    leastExposure: row.least_exposure,
    worse: row.worse,
    unit: { per: row.unit_per, label: row.unit_label },
    exposureUnit: row.exposure_unit,
    tell: row.tell.map((id) => ({ id, name: names.get(id) ?? id })),
    reason: row.reason,
    setBy: { id: row.actor_id, name: row.actor_name },
    recordedAt: row.recorded_at.toISOString(),
  };
}

async function readLevels(client: PoolClient, tenantId: string, rows: LevelsRow[]): Promise<IndicatorLevels[]> {
  const names = await peopleNames(client, tenantId, [...new Set(rows.flatMap((row) => row.tell))]);
  return rows.map((row) => levelsOf(row, names));
}

/** Every setting of one indicator's levels, newest first by the day it is in force from. */
export async function indicatorLevelsRows(
  client: PoolClient,
  tenantId: string,
  indicatorId: string,
  version: number,
): Promise<IndicatorLevels[]> {
  const rows = await client.query<LevelsRow>(
    `${levelsSql} WHERE l.tenant_id=$1 AND l.definition_id=$2 AND l.definition_version=$3 ORDER BY ${newestFirst} LIMIT $4`,
    [tenantId, indicatorId, version, INDICATOR_LEVEL_LIMITS.maxListed],
  );
  return readLevels(client, tenantId, rows.rows);
}

/**
 * The setting in force on a day: the latest day on or before it, and of two for one day the one recorded later. A
 * setting with neither a target nor an alert level ends the levels, so nothing is in force.
 */
export function levelsInForceOn(levels: readonly IndicatorLevels[], day: string): IndicatorLevels | undefined {
  const standing = levels
    .filter((entry) => entry.inForceFrom <= day)
    .sort(
      (left, right) =>
        right.inForceFrom.localeCompare(left.inForceFrom) ||
        right.recordedAt.localeCompare(left.recordedAt) ||
        right.id.localeCompare(left.id),
    )[0];
  return standing && (standing.target !== null || standing.alertLevel !== null) ? standing : undefined;
}

function requireReader(principal: AuthContext): void {
  if (!principal.capabilities.includes('evidence:read') && !principal.capabilities.includes('sms:configure'))
    throw new DomainError(
      403,
      'capability_required',
      'Reading an indicator’s levels needs permission to read indicator results or to configure safety records',
      { capability: 'evidence:read' },
    );
}

async function organizationToday(client: PoolClient, tenantId: string): Promise<string> {
  const row = await client.query<{ day: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE COALESCE(time_zone,'UTC'),'YYYY-MM-DD') AS day FROM tenants WHERE id=$1`,
    [tenantId],
  );
  return row.rows[0]?.day ?? new Date().toISOString().slice(0, 10);
}

/** GET /v1/indicators/:indicatorId/versions/:version/levels: every setting, with who set it. */
export async function listIndicatorLevels(
  client: PoolClient,
  principal: AuthContext,
  indicatorId: string,
  version: number,
): Promise<IndicatorLevelsList> {
  requireReader(principal);
  const definition = findIndicatorDefinition(indicatorId, version);
  const levels = await indicatorLevelsRows(client, principal.tenantId, indicatorId, version);
  if (!definition && !levels.length)
    throw new DomainError(404, 'indicator_not_found', 'No indicator with this id and version is registered');
  const earlier = levels.length
    ? []
    : (
        await client.query<LevelsRow>(
          `${levelsSql} WHERE l.tenant_id=$1 AND l.definition_id=$2 AND l.definition_version<$3
           ORDER BY l.definition_version DESC,${newestFirst} LIMIT 1`,
          [principal.tenantId, indicatorId, version],
        )
      ).rows;
  return {
    definition: {
      id: indicatorId,
      version,
      title: definition?.title ?? null,
      worse: definition ? indicatorWorse(definition) : null,
      unitLabel: definition?.unit.label ?? null,
      exposureUnit: definition ? exposureUnitWords(definition) : null,
    },
    levels,
    inForceToday: levelsInForceOn(levels, await organizationToday(client, principal.tenantId))?.id ?? null,
    mayBeTold: principal.capabilities.includes('sms:configure')
      ? (
          await client.query<{ id: string; name: string }>(
            `SELECT id,name FROM principals WHERE tenant_id=$1 AND active AND kind='human'
             AND 'evidence:read'=ANY(capabilities) ORDER BY name,id LIMIT 200`,
            [principal.tenantId],
          )
        ).rows
      : [],
    earlierVersion: (await readLevels(client, principal.tenantId, earlier))[0] ?? null,
  };
}

const realDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
};

function level(text: string | null | undefined, name: string): Rational | null {
  if (text === null || text === undefined) return null;
  const value = parseDecimal(text);
  if (!value) throw new DomainError(400, 'invalid_indicator_level', `The ${name} is not a decimal number`);
  return value;
}

/**
 * Sets the levels of one indicator from a day: by a person who may configure safety records. Nothing already recorded
 * is compared again, and no notice is written.
 */
export async function setIndicatorLevels(
  client: PoolClient,
  actor: AuthContext,
  indicatorId: string,
  version: number,
  input: IndicatorLevelsSet,
  key: string,
): Promise<{ response: IndicatorLevelsSetResponse; replayed: boolean }> {
  if (actor.kind !== 'human')
    throw new DomainError(403, 'person_required', 'An indicator’s levels are set by a person');
  if (!actor.capabilities.includes('sms:configure'))
    throw new DomainError(
      403,
      'capability_required',
      'An indicator’s levels are set by a person who may configure safety records',
      { capability: 'sms:configure' },
    );
  const read = async (id: string): Promise<IndicatorLevelsSetResponse> => {
    const rows = await client.query<LevelsRow>(`${levelsSql} WHERE l.tenant_id=$1 AND l.id=$2`, [actor.tenantId, id]);
    return { levels: (await readLevels(client, actor.tenantId, rows.rows))[0]!, commandId: id };
  };
  const result = await idempotent(
    client,
    actor,
    `indicator-levels:${indicatorId}@${version}`,
    key,
    input,
    async () => {
      const definition = findIndicatorDefinition(indicatorId, version);
      if (!definition)
        throw new DomainError(404, 'indicator_not_found', 'No indicator with this id and version is registered');
      if (!realDay(input.inForceFrom))
        throw new DomainError(400, 'invalid_indicator_level', 'The day the levels are in force from is not a date');
      const worse = indicatorWorse(definition);
      const target = level(input.target, 'target');
      const alert = level(input.alertLevel, 'alert level');
      level(input.leastExposure, 'least exposure');
      if (target && alert && (worse === 'higher' ? compare(target, alert) > 0 : compare(target, alert) < 0))
        throw new DomainError(
          400,
          'target_beyond_alert_level',
          worse === 'higher'
            ? 'For this indicator a higher rate is worse: the target cannot be above the alert level'
            : 'For this indicator a lower rate is worse: the target cannot be below the alert level',
        );
      const tell = [...new Set(input.tell ?? [])];
      if (tell.length) {
        const readers = await client.query<{ id: string }>(
          `SELECT id FROM principals WHERE tenant_id=$1 AND id=ANY($2::text[]) AND active AND kind='human'
           AND 'evidence:read'=ANY(capabilities)`,
          [actor.tenantId, tell],
        );
        const found = new Set(readers.rows.map((row) => row.id));
        const missing = tell.filter((id) => !found.has(id));
        if (missing.length)
          throw new DomainError(
            400,
            'indicator_reader_required',
            `Only an active person who may read indicator results can be told: ${missing.join(', ')}`,
          );
      }
      await lockIndicatorLevels(client, actor.tenantId, indicatorId, version);
      const latest = (
        await client.query<{ id: string }>(
          `SELECT id FROM indicator_levels WHERE tenant_id=$1 AND definition_id=$2 AND definition_version=$3
           ORDER BY recorded_at DESC,id DESC LIMIT 1`,
          [actor.tenantId, indicatorId, version],
        )
      ).rows[0];
      if ((latest?.id ?? null) !== input.expectedLatest)
        throw new DomainError(
          409,
          'stale_basis',
          'The levels of this indicator changed since they were shown; review them and set them again',
        );
      const row = {
        definitionId: indicatorId,
        definitionVersion: version,
        inForceFrom: input.inForceFrom,
        target: input.target ?? null,
        alertLevel: input.alertLevel ?? null,
        leastExposure: input.leastExposure ?? null,
        worse,
        unit: { per: definition.unit.per, label: definition.unit.label },
        exposureUnit: exposureUnitWords(definition),
        tell,
        reason: input.reason.trim(),
      };
      const event = await appendEvent(client, actor, {
        type: 'indicator.levels.set',
        stream: `indicator-levels:${indicatorId}@${version}`,
        payload: { kind: 'indicator.levels.set', ...row },
      });
      await client.query(
        `INSERT INTO indicator_levels(id,tenant_id,definition_id,definition_version,in_force_from,target,alert_level,
         least_exposure,worse,unit_per,unit_label,exposure_unit,tell,reason,actor_id,recorded_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          event.id,
          actor.tenantId,
          indicatorId,
          version,
          row.inForceFrom,
          row.target,
          row.alertLevel,
          row.leastExposure,
          worse,
          row.unit.per,
          row.unit.label,
          row.exposureUnit,
          tell,
          row.reason,
          actor.id,
          event.received_at,
        ],
      );
      await client.query(
        'INSERT INTO command_records(id,tenant_id,kind,actor_id,recorded_at,payload) VALUES($1,$2,$3,$4,$5,$6)',
        [event.id, actor.tenantId, 'indicator.levels.set', actor.id, event.received_at, event.payload],
      );
      return { id: event.id, value: event.id };
    },
    async (id) => id,
  );
  return { response: await read(result.value), replayed: result.replayed };
}

export interface LevelStanding {
  outcome: IndicatorLevelComparison['outcome'];
  notCompared: IndicatorNotCompared | null;
  target: IndicatorTargetStanding | null;
}

/**
 * Where a result stands to a setting of levels. The comparison is of exact fractions: nothing is rounded first. A
 * result that states no rate, or whose exposure is below the least the organization compares, is not compared.
 */
export function compareWithLevels(
  result: Pick<IndicatorResult, 'status' | 'rate' | 'exposure'>,
  levels: Pick<IndicatorLevels, 'target' | 'alertLevel' | 'leastExposure' | 'worse'>,
): LevelStanding {
  const notCompared = (reason: IndicatorNotCompared): LevelStanding => ({
    outcome: 'not_compared',
    notCompared: reason,
    target: null,
  });
  if (result.status === 'conflicting') return notCompared('conflicting');
  if (result.status !== 'supported' || !result.rate) return notCompared('insufficient');
  const least = levels.leastExposure === null ? null : parseDecimal(levels.leastExposure);
  const exposure = rational(BigInt(result.exposure.value.numerator), BigInt(result.exposure.value.denominator));
  if (least && compare(exposure, least) < 0) return notCompared('below_least_exposure');
  const rate = rational(BigInt(result.rate.value.numerator), BigInt(result.rate.value.denominator));
  // Positive when the rate is on the worse side of the level, zero when it equals it.
  const beyond = (text: string) => compare(rate, parseDecimal(text)!) * (levels.worse === 'higher' ? 1 : -1);
  const target =
    levels.target === null
      ? null
      : beyond(levels.target) > 0
        ? 'beyond'
        : beyond(levels.target) === 0
          ? 'at'
          : 'better';
  if (levels.alertLevel === null) return { outcome: 'not_compared', notCompared: 'no_alert_level', target };
  return { outcome: beyond(levels.alertLevel) >= 0 ? 'at_or_beyond_alert' : 'within', notCompared: null, target };
}

/** A decimal as people write it: no trailing zeros after the point. */
const plain = (decimal: string) => (decimal.includes('.') ? decimal.replace(/\.?0+$/, '') : decimal);

/** "2 in 44 flights": what was counted and what it was divided by, in the exposure kind's own words. */
function countedWords(result: IndicatorResult): string {
  const kind = findExposureKind(result.exposureKind.id, result.exposureKind.version);
  const amount = plain(result.exposure.decimal);
  const unit = kind?.wording ? pluralWords(kind.wording.unit, amount) : result.exposure.unit.replaceAll('_', ' ');
  return `${result.eventCount} in ${amount} ${unit}`;
}

/**
 * Compares a result just recorded with the levels on file that are in force on the last day of its window, keeps the
 * comparison, and writes the notice when it is at or beyond the alert level and the result compared before it was not.
 * With no levels in force for that day it writes nothing. Called in the transaction that records the result, which
 * holds the indicator's lock.
 */
export async function compareRecordedResult(
  client: PoolClient,
  actor: AuthContext,
  record: ControlIndicatorResultRecord,
): Promise<void> {
  const { id, version } = record.result.definition;
  const row = (
    await client.query<LevelsRow & { zone: string }>(
      `${levelsSql} JOIN tenants t ON t.id=l.tenant_id
       WHERE l.tenant_id=$1 AND l.definition_id=$2 AND l.definition_version=$3
        AND l.in_force_from<=(($4::timestamptz-interval '1 millisecond') AT TIME ZONE COALESCE(t.time_zone,'UTC'))::date
       ORDER BY ${newestFirst} LIMIT 1`,
      [actor.tenantId, id, version, record.result.window.end],
    )
  ).rows[0];
  if (!row || (row.target === null && row.alert_level === null)) return;
  const levels = levelsOf(row, new Map());
  const standing = compareWithLevels(record.result, levels);
  const before = (
    await client.query<{ outcome: string }>(
      `SELECT outcome FROM indicator_level_comparisons WHERE tenant_id=$1 AND definition_id=$2 AND definition_version=$3
       AND outcome<>'not_compared' ORDER BY compared_at DESC,result_id DESC LIMIT 1`,
      [actor.tenantId, id, version],
    )
  ).rows[0];
  await client.query(
    `INSERT INTO indicator_level_comparisons(result_id,tenant_id,levels_id,definition_id,definition_version,outcome,
     not_compared,target,compared_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      record.id,
      actor.tenantId,
      levels.id,
      id,
      version,
      standing.outcome,
      standing.notCompared,
      standing.target,
      record.recordedAt,
    ],
  );
  if (standing.outcome !== 'at_or_beyond_alert' || before?.outcome === 'at_or_beyond_alert' || !row.tell.length) return;
  const readers = await client.query<{ id: string }>(
    `SELECT id FROM principals WHERE tenant_id=$1 AND id=ANY($2::text[]) AND active AND kind='human'
     AND 'evidence:read'=ANY(capabilities)`,
    [actor.tenantId, row.tell],
  );
  const title = findIndicatorDefinition(id, version)?.title ?? id;
  await queueNotices(
    client,
    actor.tenantId,
    readers.rows.map((reader) => ({
      key: noticeKey(['indicator.alert', record.id]),
      recipientId: reader.id,
      event: 'indicator.alert' as const,
      record: {
        label: 'Indicator',
        id: `${id}@${version}`,
        reference: id,
        title,
        path: noticePath('reports', 'indicators', id, String(version)),
      },
      by: actor.name,
      ownDoing: reader.id === actor.id,
      indicator: {
        window: { ...record.result.window },
        rate: `${record.result.rate!.decimal} ${record.result.rate!.label}`,
        counted: countedWords(record.result),
        alertLevel: `${plain(levels.alertLevel!)} ${levels.unit.label}`,
        setBy: levels.setBy.name,
        setAt: levels.recordedAt,
      },
    })),
  );
}

/** What each of these recorded results was compared with, by result id. A result with no entry was not compared. */
export async function indicatorComparisons(
  client: PoolClient,
  tenantId: string,
  resultIds: string[],
): Promise<Map<string, IndicatorLevelComparison>> {
  if (!resultIds.length) return new Map();
  const rows = await client.query<{
    result_id: string;
    levels_id: string;
    outcome: IndicatorLevelComparison['outcome'];
    not_compared: IndicatorNotCompared | null;
    target: IndicatorTargetStanding | null;
    compared_at: Date;
  }>(
    `SELECT result_id,levels_id,outcome,not_compared,target,compared_at FROM indicator_level_comparisons
     WHERE tenant_id=$1 AND result_id=ANY($2::text[])`,
    [tenantId, resultIds],
  );
  return new Map(
    rows.rows.map((row) => [
      row.result_id,
      {
        resultId: row.result_id,
        levelsId: row.levels_id,
        outcome: row.outcome,
        notCompared: row.not_compared,
        target: row.target,
        comparedAt: row.compared_at.toISOString(),
      },
    ]),
  );
}

const notComparedWords: Record<IndicatorNotCompared, string> = {
  insufficient: 'it states no rate',
  conflicting: 'its evidence conflicts',
  below_least_exposure: 'it covers less than the organization compares',
  no_alert_level: 'no alert level was in force for it',
};

/**
 * The indicators whose most recently recorded compared result is at or beyond its alert level, for the Safety home. A
 * later result that was not compared neither clears nor repeats an entry; the entry says so.
 */
export async function indicatorsAtAlert(client: PoolClient, tenantId: string): Promise<IndicatorAtAlert[]> {
  const rows = await client.query<{
    result_id: string;
    record: ControlIndicatorResultRecord;
    zone: string;
    later_at: Date | null;
    later_reason: IndicatorNotCompared | null;
  }>(
    `SELECT c.result_id,r.record,COALESCE(t.time_zone,'UTC') AS zone,n.compared_at AS later_at,n.not_compared AS later_reason
     FROM (SELECT DISTINCT ON(definition_id,definition_version) * FROM indicator_level_comparisons
       WHERE tenant_id=$1 AND outcome<>'not_compared'
       ORDER BY definition_id,definition_version,compared_at DESC,result_id DESC) c
     JOIN control_indicator_results r ON r.tenant_id=c.tenant_id AND r.id=c.result_id
     JOIN tenants t ON t.id=c.tenant_id
     LEFT JOIN LATERAL(SELECT x.compared_at,x.not_compared FROM indicator_level_comparisons x
       WHERE x.tenant_id=c.tenant_id AND x.definition_id=c.definition_id AND x.definition_version=c.definition_version
        AND x.outcome='not_compared' AND (x.compared_at,x.result_id)>(c.compared_at,c.result_id)
       ORDER BY x.compared_at DESC,x.result_id DESC LIMIT 1) n ON true
     WHERE c.outcome='at_or_beyond_alert' ORDER BY c.compared_at DESC,c.result_id LIMIT 50`,
    [tenantId],
  );
  if (!rows.rows.length) return [];
  const levels = await client.query<LevelsRow & { result_id: string }>(
    `${levelsSql.replace('SELECT ', 'SELECT c.result_id,')} JOIN indicator_level_comparisons c
       ON c.tenant_id=l.tenant_id AND c.levels_id=l.id
     WHERE c.tenant_id=$1 AND c.result_id=ANY($2::text[])`,
    [tenantId, rows.rows.map((row) => row.result_id)],
  );
  const comparedWith = new Map(levels.rows.map((row) => [row.result_id, levelsOf(row, new Map())]));
  return rows.rows.flatMap((row): IndicatorAtAlert[] => {
    const set = comparedWith.get(row.result_id);
    const result = row.record.result;
    if (!set || set.alertLevel === null || !result.rate) return [];
    const { id, version } = result.definition;
    const title = findIndicatorDefinition(id, version)?.title ?? null;
    const setDay = noticeDay(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: row.zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(set.recordedAt)),
    ).replace(/^\S+ /, '');
    const later =
      row.later_at && row.later_reason ? { recordedAt: row.later_at.toISOString(), reason: row.later_reason } : null;
    const sentence =
      `${result.rate.decimal} ${result.rate.label} for ${noticeWindowDays(result.window, row.zone)} (${countedWords(result)}). ` +
      `The alert level is ${plain(set.alertLevel)} ${set.unit.label}, set by ${set.setBy.name} on ${setDay}.` +
      (later ? ` A later result was recorded and not compared: ${notComparedWords[later.reason]}.` : '');
    return [
      {
        definition: { id, version, title },
        resultId: row.result_id,
        window: { ...result.window },
        rate: { decimal: result.rate.decimal, label: result.rate.label },
        eventCount: result.eventCount,
        exposure: { decimal: result.exposure.decimal, unit: result.exposure.unit },
        alertLevel: set.alertLevel,
        levelsId: set.id,
        setBy: set.setBy,
        setAt: set.recordedAt,
        recordedAt: row.record.recordedAt,
        laterNotCompared: later,
        sentence,
      },
    ];
  });
}
