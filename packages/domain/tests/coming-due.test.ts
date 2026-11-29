import { describe, expect, it } from 'vitest';
import type { RuleEvaluationRecord } from '@ledger/contracts';
import { checkKindDigest, listCheckKinds, type CheckObservation } from '../src/check-kinds.js';
import '../src/check-kind-library.js';
import { totalFromOpeningV1 } from '../src/check-kind-library-combined.js';
import { dueTimeOrTotalV1 } from '../src/check-kind-library-due.js';
import { valueWithinLimitV2 } from '../src/check-kind-library-records.js';
import {
  aboutSubject,
  byDate,
  dueReading,
  orderByHowSoon,
  totalBasis,
  totalRestsOn,
  withinDistance,
  worksOut,
  type DueReading,
} from '../src/coming-due.js';

// What comes due (docs/design/coming-due.md): what a kind's own result says is next due, and how the read places it.

const NOW = '2026-11-10T18:00:00.000Z';
const ZONE = 'America/Denver';
const clock = { mode: 'wall' as const, evaluatedAt: NOW, timeZone: ZONE };
let sequence = 0;

function record(
  recordType: string,
  body: Record<string, unknown>,
  time: { start: string; end?: string },
  subjectId = 'RIDGE-AC-1',
): CheckObservation {
  const interval = { start: time.start, ...(time.end ? { end: time.end } : {}) };
  return {
    id: `${recordType}-${++sequence}`,
    type: 'operator.record',
    version: 1,
    occurredAt: time.start,
    interval,
    observation: {
      type: 'operator.record',
      version: 1,
      occurredAt: time.start,
      interval,
      subject: { kind: 'aircraft', id: subjectId, scope: 'source' },
      values: { recordType, recordVersion: 1, record: body },
    },
  };
}

const inspection = (due: { nextDueAt?: string; hours?: number }) =>
  record(
    'aircraft.inspection',
    {
      inspectedAt: '2026-06-01T15:00:00Z',
      ...(due.nextDueAt ? { nextDueAt: due.nextDueAt } : {}),
      ...(due.hours === undefined ? {} : { nextDueTimeInServiceHours: due.hours }),
    },
    { start: '2026-06-01T15:00:00Z', ...(due.nextDueAt ? { end: due.nextDueAt } : {}) },
  );
const opening = (totalTimeHours: number) =>
  record(
    'aircraft.time-in-service',
    { totalTimeHours, coveredThroughAt: '2026-10-01T06:00:00Z', coverage: 'complete' },
    { start: '2026-10-01T06:00:00Z' },
  );
const flown = (takeoffAt: string, landingAt: string) =>
  record('flight.record', { takeoffAt, landingAt }, { start: takeoffAt, end: landingAt }, 'RIDGE-F-1');

const dueParams = {
  dueDescribes: 'inspection',
  dueTimeField: 'values.record.nextDueAt',
  dueTotalField: 'values.record.nextDueTimeInServiceHours',
  openingField: 'values.record.totalTimeHours',
  openingAtField: 'values.record.coveredThroughAt',
  additionsStartField: 'values.takeoffAt',
  additionsEndField: 'values.landingAt',
  recordedStartField: 'values.record.takeoffAt',
  recordedEndField: 'values.record.landingAt',
  totalDescribes: 'in service',
  unit: 'h',
};

describe('what a kind’s own result says is next due', () => {
  it('is declared by two kinds, and declaring it moves no kind’s digest', () => {
    const declaring = listCheckKinds()
      .map((definition) => `${definition.id}@${definition.version}`)
      .filter((key) => ['due.time-or-total@1', 'total.from-opening@1', 'value.within-limit@2'].includes(key));
    expect(declaring.sort()).toEqual(['due.time-or-total@1', 'total.from-opening@1', 'value.within-limit@2']);
    expect(typeof dueTimeOrTotalV1.comesDue).toBe('function');
    expect(typeof totalFromOpeningV1.comesDue).toBe('function');
    // A recorded value within a limit is as often a wind as a count that only grows: the kind does not declare it.
    expect(valueWithinLimitV2.comesDue).toBeUndefined();
    const { comesDue: _left, ...plain } = dueTimeOrTotalV1;
    expect(checkKindDigest(plain)).toBe(checkKindDigest(dueTimeOrTotalV1));
  });

  it('reads a due time and a due total from the details the check itself recorded, as of now', () => {
    const flight = flown('2026-10-20T15:00:00Z', '2026-10-20T17:30:00Z');
    const result = dueTimeOrTotalV1.evaluate(
      dueParams,
      {
        due: [inspection({ nextDueAt: '2026-12-01T07:00:00Z', hours: 350 })],
        opening: [opening(300)],
        additions: [],
        recordedAdditions: [flight],
      },
      clock,
    );
    expect(result).toMatchObject({ outcome: 'pass', reasonCode: 'within_due' });
    expect(dueTimeOrTotalV1.comesDue!(dueParams, result)).toEqual({
      dueAt: '2026-12-01T07:00:00.000Z',
      total: { due: 350, now: 302.5, passed: false, unit: 'h', describes: 'in service' },
      totalFrom: { opening: 'opening', additions: ['additions', 'recordedAdditions'] },
    });
  });

  it('says a total has passed exactly when the check does', () => {
    const at = (hours: number) => {
      const result = dueTimeOrTotalV1.evaluate(
        dueParams,
        { due: [inspection({ hours: 300 })], opening: [opening(hours)], additions: [], recordedAdditions: [] },
        clock,
      );
      return [result.outcome, dueTimeOrTotalV1.comesDue!(dueParams, result)!.total!.passed];
    };
    expect(at(299.9)).toEqual(['pass', false]);
    expect(at(300)).toEqual(['pass', false]);
    expect(at(300.1)).toEqual(['attention', true]);
  });

  it('states a due total with no total now when no opening total is on file, and nothing when no next due is stated', () => {
    const noOpening = dueTimeOrTotalV1.evaluate(
      dueParams,
      { due: [inspection({ hours: 350 })], opening: [], additions: [], recordedAdditions: [] },
      clock,
    );
    expect(noOpening.reasonCode).toBe('opening_balance_missing');
    expect(dueTimeOrTotalV1.comesDue!(dueParams, noOpening)!.total).toEqual({
      due: 350,
      now: null,
      passed: false,
      unit: 'h',
      describes: 'in service',
    });
    const unstated = dueTimeOrTotalV1.evaluate(
      dueParams,
      { due: [inspection({})], opening: [opening(300)], additions: [], recordedAdditions: [] },
      clock,
    );
    expect(unstated.reasonCode).toBe('due_not_stated');
    const said = dueTimeOrTotalV1.comesDue!(dueParams, unstated)!;
    expect(said.dueAt).toBeUndefined();
    expect(said.total).toBeUndefined();
  });

  it('says nothing for a rule asked as of a flight', () => {
    expect(
      dueTimeOrTotalV1.comesDue!({ ...dueParams, recordedTimeField: 'values.record.takeoffAt' }, { details: {} }),
    ).toBeUndefined();
  });

  it('takes a total with an upper limit as coming due at the limit, and no other total', () => {
    const params = {
      openingField: 'values.record.totalTimeHours',
      additionsStartField: 'values.record.takeoffAt',
      additionsEndField: 'values.record.landingAt',
      unit: 'h',
    };
    const inputs = {
      opening: [opening(98)],
      additions: [flown('2026-10-20T15:00:00Z', '2026-10-20T17:00:00Z')],
    };
    const below = { ...params, comparison: 'below' as const, limit: 100 };
    const reached = totalFromOpeningV1.evaluate(below, inputs, clock);
    expect(reached).toMatchObject({ outcome: 'attention', reasonCode: 'total_outside_limit' });
    expect(totalFromOpeningV1.comesDue!(below, reached)!.total).toEqual({
      due: 100,
      now: 100,
      passed: true,
      added: 1,
      unit: 'h',
    });
    const atMost = { ...params, comparison: 'at_most' as const, limit: 100 };
    expect(
      totalFromOpeningV1.comesDue!(atMost, totalFromOpeningV1.evaluate(atMost, inputs, clock))!.total,
    ).toMatchObject({
      now: 100,
      passed: false,
    });
    // A fixed limit is stated even when the engine recorded no details, so the item says why its total is missing.
    expect(totalFromOpeningV1.comesDue!(below, {})!.total).toEqual({ due: 100, now: null, passed: false, unit: 'h' });
    expect(totalFromOpeningV1.comesDue!({ ...params, comparison: 'at_least', limit: 100 }, reached)).toBeUndefined();
    expect(totalFromOpeningV1.comesDue!(params, reached)).toBeUndefined();
  });
});

const reading = (
  id: string,
  parts: { dueAt?: string; left?: number | null; unit?: string; passed?: boolean; readFor?: string[] },
): DueReading => {
  const dated = parts.dueAt ? byDate(parts.dueAt, NOW, ZONE) : null;
  const totalPassed = typeof parts.left === 'number' && parts.left < 0;
  return {
    subject: { scope: 'source', kind: 'aircraft', id, sourceId: 'operator-records' },
    readFor: (parts.readFor ?? []).map((other) => ({
      scope: 'source' as const,
      kind: 'aircraft' as const,
      id: other,
      sourceId: 'operator-records',
    })),
    rule: { adoptionId: 'adoption', packId: 'pack', ruleId: 'pack.rule' },
    evaluationId: `evaluation-${id}`,
    evaluatedAt: NOW,
    reading: 'A sentence.',
    reasonCode: 'within_due',
    byDate: dated,
    byTotal:
      parts.left === undefined
        ? null
        : {
            due: 100,
            now: parts.left === null ? null : 100 - parts.left,
            left: parts.left,
            passed: totalPassed,
            unit: parts.unit ?? 'h',
            describes: null,
            restsOn: null,
          },
    passed: parts.passed ?? Boolean(dated?.passed || totalPassed),
  };
};

describe('how the read places what comes due', () => {
  it('counts days on the organization’s calendar, and says a due time has passed by the instant', () => {
    // 06:30 UTC on the 11th is still the 10th in Denver: due today, and not yet passed at 18:00 UTC on the 10th.
    expect(byDate('2026-11-11T06:30:00.000Z', NOW, ZONE)).toEqual({
      dueAt: '2026-11-11T06:30:00.000Z',
      dueOn: '2026-11-10',
      days: 0,
      passed: false,
    });
    expect(byDate('2026-11-10T07:00:00.000Z', NOW, ZONE)).toMatchObject({ dueOn: '2026-11-10', days: 0, passed: true });
    expect(byDate('2026-12-10T07:00:00.000Z', NOW, ZONE)).toMatchObject({ dueOn: '2026-12-10', days: 30 });
    expect(byDate('2026-11-01T06:00:00.000Z', NOW, ZONE)).toMatchObject({ days: -9, passed: true });
  });

  it('puts past due first, then each item at its better place by date or by what is left of its unit', () => {
    const ordered = orderByHowSoon([
      reading('DATE-90', { dueAt: '2027-02-08T07:00:00.000Z' }),
      reading('HOURS-40', { left: 40 }),
      reading('DATE-5', { dueAt: '2026-11-15T07:00:00.000Z' }),
      reading('HOURS-2', { left: 2 }),
      reading('BOTH', { dueAt: '2027-06-01T07:00:00.000Z', left: 10 }),
      reading('CYCLES-3', { left: 3, unit: 'cycles' }),
      reading('PAST-HOURS', { left: -1.5 }),
      reading('PAST-DATE', { dueAt: '2026-11-01T07:00:00.000Z' }),
      reading('DATE-30', { dueAt: '2026-12-10T07:00:00.000Z' }),
    ]).map((item) => item.subject.id);
    expect(ordered).toEqual([
      'PAST-DATE',
      'PAST-HOURS',
      // First on a scale: the soonest date, the fewest hours left, the fewest cycles left.
      'DATE-5',
      'HOURS-2',
      'CYCLES-3',
      // Second: BOTH is second by hours, though last by date.
      'DATE-30',
      'BOTH',
      'DATE-90',
      'HOURS-40',
    ]);
  });

  it('keeps what a distance filter speaks of, past due always, and everything with no filter', () => {
    const near = reading('NEAR', { dueAt: '2026-11-15T07:00:00.000Z', left: 80 });
    const far = reading('FAR', { dueAt: '2027-06-01T07:00:00.000Z', left: 80 });
    const fewHours = reading('FEW', { left: 4 });
    const cycles = reading('CYCLES', { left: 2, unit: 'cycles' });
    const past = reading('PAST', { dueAt: '2026-11-01T07:00:00.000Z' });
    const all = [near, far, fewHours, cycles, past];
    const kept = (query: { withinDays?: number; withinHours?: number }) =>
      all.filter((item) => withinDistance(item, query)).map((item) => item.subject.id);
    expect(kept({})).toEqual(['NEAR', 'FAR', 'FEW', 'CYCLES', 'PAST']);
    expect(kept({ withinDays: 30 })).toEqual(['NEAR', 'PAST']);
    expect(kept({ withinDays: 4 })).toEqual(['PAST']);
    expect(kept({ withinDays: 5 })).toEqual(['NEAR', 'PAST']);
    expect(kept({ withinHours: 10 })).toEqual(['FEW', 'PAST']);
    expect(kept({ withinDays: 30, withinHours: 100 })).toEqual(['NEAR', 'FAR', 'FEW', 'PAST']);
  });

  it('keeps one subject’s own items and those whose rule read it', () => {
    const part = reading('RIDGE-PROP-1', { left: 5, readFor: ['RIDGE-AC-1'] });
    expect(aboutSubject(part, undefined)).toBe(true);
    expect(aboutSubject(part, 'RIDGE-PROP-1')).toBe(true);
    expect(aboutSubject(part, 'RIDGE-AC-1')).toBe(true);
    expect(aboutSubject(part, 'RIDGE-AC-2')).toBe(false);
  });

  it('places a reading with a date or a derived total, and no other', () => {
    expect(worksOut(reading('A', { dueAt: '2026-12-10T07:00:00.000Z', left: null }))).toBe(true);
    expect(worksOut(reading('B', { left: 3 }))).toBe(true);
    expect(worksOut(reading('C', { left: null }))).toBe(false);
    expect(worksOut(reading('D', {}))).toBe(false);
  });

  it('says what a total rests on from the evidence the result relied on and when each record is of', () => {
    const evidence = (observationId: string) => ({ observationId }) as RuleEvaluationRecord['evidence'][number];
    const input = (name: string, observationIds: string[]) =>
      ({ name, observationIds }) as RuleEvaluationRecord['inputs'][number];
    const from = { opening: 'opening', additions: ['additions', 'recordedAdditions'] };
    const basis = totalBasis(
      {
        inputs: [
          input('due', ['inspection']),
          input('opening', ['total-old', 'total']),
          input('additions', ['report']),
          input('recordedAdditions', ['flight', 'unread']),
        ],
        evidence: ['inspection', 'total', 'report', 'flight'].map(evidence),
      },
      from,
      undefined,
    );
    // Only what the result relied on: an older total and a record it did not read are not what the total rests on.
    expect(basis).toEqual({ opening: ['total'], later: ['report', 'flight'], added: null });
    const times: Record<string, string> = {
      total: '2026-10-01T06:00:00.000Z',
      report: '2026-10-12T15:00:00.000Z',
      flight: '2026-10-20T15:00:00.000Z',
    };
    expect(totalRestsOn(basis, (id) => times[id])).toEqual({
      openingAt: '2026-10-01T06:00:00.000Z',
      added: null,
      latestAddedAt: '2026-10-20T15:00:00.000Z',
    });
    // No later record: the total is as of the opening total.
    expect(totalRestsOn({ opening: ['total'], later: [], added: 0 }, (id) => times[id])).toEqual({
      openingAt: '2026-10-01T06:00:00.000Z',
      added: 0,
      latestAddedAt: null,
    });
  });
});

describe('one recorded result as the list reads it', () => {
  const evaluation = (parts: Partial<RuleEvaluationRecord>): RuleEvaluationRecord =>
    ({
      id: 'evaluation-1',
      subject: { scope: 'source', kind: 'component', id: 'RIDGE-PROP-1', sourceId: 'operator-records' },
      adoption: { id: 'adoption-1' },
      pack: { id: 'pack', version: 1 },
      rule: { id: 'pack.rule' },
      check: { kind: 'total.from-opening', version: 1 },
      parameters: {
        openingField: 'values.record.x',
        additionsField: 'values.record.y',
        comparison: 'below',
        limit: 100,
      },
      applicability: 'applicable',
      evidenceState: 'supported',
      outcome: 'pass',
      reasonCode: 'total_within_limit',
      summary: 'The total is 90.',
      details: { total: 90, limit: 100, additionCount: 2 },
      evidence: [],
      inputs: [
        {
          name: 'additions',
          observationIds: [],
          subject: { scope: 'source', kind: 'aircraft', id: 'RIDGE-AC-1', sourceId: 'operator-records' },
        },
      ],
      clock: { mode: 'wall', evaluatedAt: NOW },
      ...parts,
    }) as unknown as RuleEvaluationRecord;

  it('carries the subject, the subjects its rule read for it, and what is left', () => {
    expect(dueReading(evaluation({}), NOW, ZONE)).toMatchObject({
      subject: { id: 'RIDGE-PROP-1' },
      readFor: [{ kind: 'aircraft', id: 'RIDGE-AC-1' }],
      rule: { adoptionId: 'adoption-1', packId: 'pack', ruleId: 'pack.rule' },
      byDate: null,
      byTotal: { due: 100, now: 90, left: 10, passed: false },
      basis: { opening: [], later: [], added: 2 },
      passed: false,
      reading: 'The total is 90.',
    });
  });

  it('leaves out a result the rule does not apply to, one a waiver relieves, and a kind that declares nothing', () => {
    expect(
      dueReading(evaluation({ applicability: 'not_applicable', outcome: 'not_applicable' }), NOW, ZONE),
    ).toBeUndefined();
    expect(dueReading(evaluation({ outcome: 'relieved' }), NOW, ZONE)).toBeUndefined();
    expect(
      dueReading(evaluation({ check: { kind: 'value.within-limit', version: 2, definitionDigest: '' } }), NOW, ZONE),
    ).toBeUndefined();
  });

  it('keeps a result with no details as one that could not be worked out', () => {
    const read = dueReading(
      evaluation({ details: undefined, outcome: 'pending', reasonCode: 'record_not_on_file', summary: 'No record.' }),
      NOW,
      ZONE,
    )!;
    expect(read.byTotal).toMatchObject({ due: 100, now: null, left: null });
    expect(worksOut(read)).toBe(false);
  });
});
