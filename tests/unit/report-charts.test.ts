import { describe, expect, it } from 'vitest';
import type { IndicatorHistory } from '../../packages/contracts/src/index.js';
import {
  exposureWords,
  lowerOfCloseLines,
  comparisonWords,
  indicatorFrame,
  indicatorGeometry,
  indicatorSentence,
  monthlyFrame,
  monthlyGeometry,
  monthlySentence,
  monthLabel,
  monthLabelEvery,
  monthTickLabels,
  narrowIndicatorFrame,
  narrowMonthlyFrame,
  niceStep,
  timeTickCount,
  timeMarkLabels,
  timeTicks,
  windowGaps,
  zeroScale,
} from '../../apps/web/src/report-charts.js';

type Result = IndicatorHistory['results'][number];

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();
function result(
  id: string,
  start: number,
  end: number,
  rate: string | null,
  status: Result['status'] = 'supported',
): Result {
  return {
    id,
    digest: 'a'.repeat(64),
    windowId: `window-${id}`,
    hazardId: 'hazard-1',
    window: { start: day(start), end: day(end) },
    recordedAt: day(end),
    recordedThrough: day(end),
    status: rate === null && status === 'supported' ? 'insufficient' : status,
    eventCount: 1,
    exposure: { decimal: '2', unit: 'flight hours' },
    rate: rate === null ? null : { decimal: rate, label: 'per flight hour' },
    comparison: null,
  };
}
type Levels = IndicatorHistory['levels'][number];
const levels = (id: string, from: number, target: string | null, alertLevel: string | null): Levels => ({
  id,
  definition: { id: 'test.indicator', version: 1 },
  inForceFrom: day(from).slice(0, 10),
  target,
  alertLevel,
  leastExposure: '20',
  worse: 'higher',
  unit: { per: 1, label: 'per flight hour' },
  exposureUnit: 'flight hours',
  tell: [],
  reason: 'Agreed at the fictional safety meeting.',
  setBy: { id: 'avery', name: 'Avery Example' },
  recordedAt: day(from),
});
/** The spans a list of settings gives, oldest first, each in force from the start of its day. */
const spans = (settings: Levels[]): IndicatorHistory['levelSpans'] =>
  settings.map((entry, index) => ({
    levelsId: entry.id,
    from: `${entry.inForceFrom}T00:00:00.000Z`,
    until: settings[index + 1] ? `${settings[index + 1]!.inForceFrom}T00:00:00.000Z` : null,
    target: entry.target,
    alertLevel: entry.alertLevel,
  }));
const history = (results: Result[], settings: Levels[] = []): IndicatorHistory => ({
  definition: {
    id: 'test.indicator',
    version: 1,
    title: 'Fictional excursions per flight hour',
    description: null,
    unitLabel: 'per flight hour',
    worse: 'higher',
  },
  levels: [...settings].reverse(),
  levelSpans: spans(settings),
  results,
  truncated: false,
  computedAt: day(40),
});

describe('scales', () => {
  it('steps by 1, 2, 2.5 or 5 times a power of ten', () => {
    expect(niceStep(10, 4)).toBe(2.5);
    expect(niceStep(0.9, 4)).toBe(0.25);
    expect(niceStep(7, 4)).toBe(2);
    expect(niceStep(0, 4)).toBe(1);
  });
  it('runs from zero to a round value at or above the largest', () => {
    expect(zeroScale(10)).toEqual({ max: 10, ticks: [0, 2.5, 5, 7.5, 10] });
    expect(zeroScale(3, 4, true)).toEqual({ max: 3, ticks: [0, 1, 2, 3] });
    expect(zeroScale(0, 4, true)).toEqual({ max: 1, ticks: [0, 1] });
    expect(zeroScale(0.35).max).toBeGreaterThanOrEqual(0.35);
  });
  it('places time ticks evenly, first and last included', () => {
    expect(timeTicks(0, 100)).toEqual([0, 25, 50, 75, 100]);
    expect(timeTicks(5, 5)).toEqual([5]);
  });
});

describe('an indicator’s results over time', () => {
  const frame = indicatorFrame;
  const baseline = frame.height - frame.bottom;

  it('puts each result at the middle of its window and at its rate, with a level drawn at its value', () => {
    const shown = indicatorGeometry(
      [result('a', 0, 10, '0.5'), result('b', 10, 20, '1'), result('c', 20, 30, null)],
      spans([levels('l1', -5, null, '1.5')]),
    );
    expect(shown.points.map((point) => point.id)).toEqual(['a', 'b', 'c']);
    const width = frame.width - frame.left - frame.right;
    expect(shown.points[0]!.x).toBeCloseTo(frame.left + width / 6, 1);
    expect(shown.points[0]!.startX).toBe(frame.left);
    expect(shown.points[2]!.endX).toBe(frame.width - frame.right);
    // The scale holds the level: 0 to 2 in steps of 0.5.
    expect(shown.yTicks.map((tick) => tick.value)).toEqual([0, 0.5, 1, 1.5, 2]);
    const height = frame.height - frame.top - frame.bottom;
    expect(shown.points[1]!.y).toBeCloseTo(baseline - height / 2, 1);
    // In force since before the chart begins: one line across the whole of it, and no target.
    expect(shown.alert).toEqual([
      {
        levelsId: 'l1',
        value: 1.5,
        startX: frame.left,
        endX: frame.width - frame.right,
        y: expect.closeTo(baseline - height * 0.75, 1),
      },
    ]);
    expect(shown.target).toEqual([]);
    // A result that states no rate sits on the baseline with no rate, never at an interpolated level.
    expect(shown.points[2]).toMatchObject({ rate: null, y: baseline, status: 'insufficient' });
  });

  it('names the stretches between windows that no result covers', () => {
    const results = [result('a', 0, 10, '1'), result('b', 20, 30, '2'), result('c', 25, 28, '1')];
    expect(windowGaps(results)).toEqual([{ from: day(10), until: day(20) }]);
    const shown = indicatorGeometry(results);
    expect(shown.gaps).toHaveLength(1);
    expect(shown.gaps[0]!.endX).toBeGreaterThan(shown.gaps[0]!.startX);
    expect(shown.alert).toEqual([]);
  });

  it('draws one result over a window of its own, and none over no results', () => {
    const one = indicatorGeometry([result('a', 3, 3, '1')]);
    expect(one.points[0]!.x).toBeCloseTo(frame.left + (frame.width - frame.left - frame.right) / 2, 1);
    expect(indicatorGeometry([]).points).toEqual([]);
  });

  it('draws each level only over the time it was in force, so last year shows last year’s levels', () => {
    const results = [result('a', 0, 10, '1'), result('b', 10, 20, '1'), result('c', 20, 30, '1')];
    // No levels before day 10; a target of 2 and an alert level of 4 from day 10; an alert level of 3 from day 20.
    const shown = indicatorGeometry(results, spans([levels('l1', 10, '2', '4'), levels('l2', 20, null, '3')]));
    const width = frame.width - frame.left - frame.right;
    const third = frame.left + width / 3;
    expect(shown.target).toHaveLength(1);
    expect(shown.target[0]).toMatchObject({ levelsId: 'l1', value: 2 });
    expect(shown.target[0]!.startX).toBeCloseTo(third, 1);
    expect(shown.target[0]!.endX).toBeCloseTo(frame.left + (2 * width) / 3, 1);
    expect(shown.alert.map((segment) => [segment.levelsId, segment.value])).toEqual([
      ['l1', 4],
      ['l2', 3],
    ]);
    expect(shown.alert[0]!.endX).toBe(shown.alert[1]!.startX);
    expect(shown.alert[1]!.endX).toBe(frame.width - frame.right);
    expect(shown.alert[0]!.y).toBeLessThan(shown.alert[1]!.y);
    // A setting that ended before the chart begins, or begins after it ends, draws nothing.
    expect(indicatorGeometry(results, spans([levels('l0', 40, '2', '4')])).alert).toEqual([]);
  });

  it('labels a time mark with its time of day where the mark before it is on the same day', () => {
    const day = (at: string) => at.slice(0, 10);
    const timeOfDay = (at: string) => at.slice(11, 16);
    expect(
      timeMarkLabels(
        ['2026-11-28T09:00:00Z', '2026-11-29T09:00:00Z', '2026-11-29T15:00:00Z', '2026-11-29T21:00:00Z'],
        day,
        timeOfDay,
      ),
    ).toEqual(['2026-11-28', '2026-11-29', '15:00', '21:00']);
    expect(timeMarkLabels([], day, timeOfDay)).toEqual([]);
  });

  it('reads an exposure in words and names the lower of two close level lines under it', () => {
    expect(exposureWords({ decimal: '0.333333', unit: 'flight_hour' })).toBe('0.333333 flight hours');
    expect(exposureWords({ decimal: '1', unit: 'flight' })).toBe('1 flight');
    expect(exposureWords({ decimal: '44', unit: 'flight' })).toBe('44 flights');
    expect(lowerOfCloseLines(200, 190)).toBe('target');
    expect(lowerOfCloseLines(150, 160)).toBe('alert');
    expect(lowerOfCloseLines(200, 120)).toBeNull();
    expect(lowerOfCloseLines(undefined, 120)).toBeNull();
  });

  it('tells the chart in one sentence: results, rates, the last result against the levels and the gaps', () => {
    expect(indicatorSentence(history([]))).toBe('No result of this indicator is recorded yet.');
    const set = levels('l1', 0, '1', '1.5');
    const compared = (entry: Result, comparison: Result['comparison']): Result => ({ ...entry, comparison });
    const told = indicatorSentence(
      history(
        [
          compared(result('a', 0, 10, '0.5'), {
            levelsId: 'l1',
            outcome: 'within',
            notCompared: null,
            target: 'better',
          }),
          compared(result('b', 20, 30, '2'), {
            levelsId: 'l1',
            outcome: 'at_or_beyond_alert',
            notCompared: null,
            target: 'beyond',
          }),
          compared(result('c', 30, 40, '1.2'), {
            levelsId: 'l1',
            outcome: 'within',
            notCompared: null,
            target: 'beyond',
          }),
        ],
        [set],
      ),
      () => 'the last window',
    );
    expect(told).toBe(
      '3 results recorded; each states a rate. Stated rates run from 0.5 to 2 per flight hour. The last result, 1.2 per flight hour for the last window, is beyond the target of 1 and within the alert level of 1.5. 1 of the 3 compared results was at or beyond the alert level. 1 stretch between windows has no recorded result.',
    );
    expect(indicatorSentence(history([result('a', 0, 10, '1')]))).toBe(
      '1 result recorded; each states a rate. The stated rate is 1 per flight hour. The organization has set no target or alert level for this indicator.',
    );
    // One compared result is counted in the singular, whichever way it stood.
    const one = (outcome: 'within' | 'at_or_beyond_alert') =>
      indicatorSentence(
        history(
          [compared(result('a', 0, 10, '2'), { levelsId: 'l1', outcome, notCompared: null, target: 'beyond' })],
          [set],
        ),
        () => 'the last window',
      );
    expect(one('within')).toContain(' The 1 compared result was not at or beyond the alert level.');
    expect(one('at_or_beyond_alert')).toContain(' The 1 compared result was at or beyond the alert level.');
    // Too little flying: shown, and said not to be compared, with the least the organization compares.
    expect(
      indicatorSentence(
        history(
          [
            compared(result('a', 0, 10, '33.33'), {
              levelsId: 'l1',
              outcome: 'not_compared',
              notCompared: 'below_least_exposure',
              target: null,
            }),
          ],
          [set],
        ),
        () => 'the last window',
      ),
    ).toBe(
      '1 result recorded; each states a rate. The stated rate is 33.33 per flight hour. The last result, 33.33 per flight hour for the last window, was not compared with the levels: results are compared over at least 20 flight hours.',
    );
    // A result recorded when no levels were in force for its window.
    expect(indicatorSentence(history([result('a', 0, 10, '1')], [set]), () => 'the last window')).toContain(
      'The last result, 1 per flight hour for the last window, was not compared: no levels were in force for it when it was recorded.',
    );
  });

  it('says in words where one result stood to the levels it was compared with', () => {
    const set = levels('l1', 0, '2', '4');
    expect(comparisonWords(null, undefined)).toBe('No levels in force');
    expect(comparisonWords({ levelsId: 'l1', outcome: 'within', notCompared: null, target: 'at' }, set)).toBe(
      'At the target of 2 and within the alert level of 4',
    );
    expect(
      comparisonWords({ levelsId: 'l1', outcome: 'at_or_beyond_alert', notCompared: null, target: 'beyond' }, set),
    ).toBe('Beyond the target of 2 and at or beyond the alert level of 4');
    expect(
      comparisonWords({ levelsId: 'l1', outcome: 'not_compared', notCompared: 'insufficient', target: null }, set),
    ).toBe('Not compared with the alert level: it states no rate');
    expect(
      comparisonWords(
        { levelsId: 'l2', outcome: 'not_compared', notCompared: 'no_alert_level', target: 'better' },
        levels('l2', 0, '2', null),
      ),
    ).toBe('Within the target of 2. Not compared with the alert level: no alert level was in force for it');
  });
});

describe('findings opened and closed per month', () => {
  const frame = monthlyFrame;
  const baseline = frame.height - frame.bottom;
  const months = ['2026-01', '2026-02', '2026-03'];

  it('draws a pair of bars a month, their heights in proportion to the counts, a zero as no height', () => {
    const shown = monthlyGeometry(months, [4, 0, 2], [1, 3, 0]);
    expect(shown.groups.map((group) => group.month)).toEqual(months);
    expect(shown.yTicks.map((tick) => tick.value)).toEqual([0, 1, 2, 3, 4]);
    const [january, february] = shown.groups;
    expect(january!.bars.map((bar) => bar.kind)).toEqual(['opened', 'closed']);
    const height = frame.height - frame.top - frame.bottom;
    expect(january!.bars[0]!.height).toBeCloseTo(height, 1);
    expect(january!.bars[1]!.height).toBeCloseTo(height / 4, 1);
    expect(february!.bars[0]).toMatchObject({ value: 0, height: 0, y: baseline });
    // The bars of a month sit side by side, closed to the right of opened.
    expect(january!.bars[1]!.x).toBeCloseTo(january!.bars[0]!.x + january!.bars[0]!.width, 1);
    expect(shown.groups[1]!.x - shown.groups[0]!.x).toBeCloseTo((frame.width - frame.left - frame.right) / 3, 1);
  });

  it('keeps a whole-number scale when nothing is counted', () => {
    expect(monthlyGeometry(months, [0, 0, 0], [0, 0, 0]).yTicks.map((tick) => tick.value)).toEqual([0, 1]);
  });

  it('names months and tells the chart in one sentence', () => {
    expect(monthLabel('2026-11')).toBe('Nov 2026');
    expect(monthlySentence(months, [4, 0, 4], [1, 3, 0])).toBe(
      'From Jan 2026 to Mar 2026, 8 findings opened and 4 closed. The most opened in one month was 4, in Jan 2026, Mar 2026.',
    );
    expect(monthlySentence(['2026-01'], [0], [0])).toBe('No counted finding opened or closed from Jan 2026.');
  });
});

describe('a chart on a phone', () => {
  // A chart is scaled to its width: on a 375 px screen a 360-unit frame draws its 11-unit labels near 11 px.
  it('is drawn in a frame near the phone’s width, so its labels keep a readable size', () => {
    expect(narrowIndicatorFrame.width).toBeLessThanOrEqual(375);
    expect(narrowMonthlyFrame.width).toBeLessThanOrEqual(375);
  });

  it('shows fewer ticks rather than smaller text', () => {
    expect(timeTickCount(indicatorFrame)).toBe(5);
    expect(timeTickCount(narrowIndicatorFrame)).toBe(3);
    expect(monthLabelEvery(12, monthlyFrame)).toBe(1);
    expect(monthLabelEvery(12, narrowMonthlyFrame)).toBe(2);
    expect(monthLabelEvery(24, monthlyFrame)).toBe(3);
    expect(monthLabelEvery(24, narrowMonthlyFrame)).toBe(3);
    const narrow = indicatorGeometry([result('a', 0, 1, '1'), result('b', 30, 31, '2')], [], narrowIndicatorFrame);
    expect(narrow.xTicks).toHaveLength(3);
  });

  it('names a year under a labelled month only, so two years never overlap', () => {
    const months = ['2025-12', '2026-01', '2026-02', '2026-03'];
    expect(monthTickLabels(months, 2)).toEqual([
      { month: 'Dec', year: '2025' },
      {},
      { month: 'Feb', year: '2026' },
      {},
    ]);
    expect(monthTickLabels(months, 1).map((label) => label.year)).toEqual(['2025', '2026', undefined, undefined]);
  });
});
