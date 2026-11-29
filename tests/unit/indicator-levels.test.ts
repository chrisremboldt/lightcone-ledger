import { describe, expect, it } from 'vitest';
import type { IndicatorLevels, IndicatorResult } from '../../packages/contracts/src/index.js';
import { compareWithLevels, indicatorWorse, levelsInForceOn } from '../../packages/domain/src/indicator-levels.js';
import { defineIndicator, indicatorDefinitionProblem } from '../../packages/domain/src/indicators.js';
import {
  noticeSentence,
  noticeWebhookBody,
  noticeWindowDays,
  renderNoticeEmail,
  type NoticeContent,
} from '../../packages/domain/src/notice-content.js';
import { registerStandardPacks, standardIndicators } from '../../packages/standard-packs/src/index.js';
import { lowReserveLandingsPer100FlightsV1 } from '../../packages/pack-example-operations/src/index.js';

// A target and an alert level an organization sets for an indicator (docs/design/indicator-levels.md).

type Compared = Pick<IndicatorResult, 'status' | 'rate' | 'exposure'>;
/** A supported result of events in exposure, per 100. */
function result(events: number, exposure: number, status: IndicatorResult['status'] = 'supported'): Compared {
  const gcd = (left: number, right: number): number => (right ? gcd(right, left % right) : left);
  const divisor = gcd(events * 100, exposure) || 1;
  return {
    status,
    exposure: {
      value: { numerator: String(exposure), denominator: '1' },
      decimal: String(exposure),
      unit: 'flight',
      coverage: 'checked',
      gaps: [],
      conflicts: [],
    },
    rate:
      status === 'supported'
        ? {
            value: { numerator: String((events * 100) / divisor), denominator: String(exposure / divisor) },
            decimal: ((events * 100) / exposure).toFixed(2),
            per: 100,
            label: 'per 100 flights',
          }
        : null,
  };
}
const set = (
  target: string | null,
  alertLevel: string | null,
  worse: 'higher' | 'lower' = 'higher',
  leastExposure: string | null = null,
) => ({ target, alertLevel, worse, leastExposure });

describe('a result against the levels an organization set', () => {
  it('is within, at or beyond the alert level, where a higher rate is worse', () => {
    expect(compareWithLevels(result(1, 50), set('2', '4'))).toEqual({
      outcome: 'within',
      notCompared: null,
      target: 'at',
    });
    expect(compareWithLevels(result(1, 100), set('2', '4'))).toMatchObject({ outcome: 'within', target: 'better' });
    expect(compareWithLevels(result(3, 100), set('2', '4'))).toMatchObject({ outcome: 'within', target: 'beyond' });
    expect(compareWithLevels(result(4, 100), set('2', '4'))).toMatchObject({ outcome: 'at_or_beyond_alert' });
    expect(compareWithLevels(result(5, 100), set('2', '4'))).toMatchObject({ outcome: 'at_or_beyond_alert' });
  });

  it('is at or beyond the alert level at or under it, where the definition says a lower rate is worse', () => {
    expect(compareWithLevels(result(95, 100), set('90', '60', 'lower'))).toMatchObject({
      outcome: 'within',
      target: 'better',
    });
    expect(compareWithLevels(result(80, 100), set('90', '60', 'lower'))).toMatchObject({
      outcome: 'within',
      target: 'beyond',
    });
    expect(compareWithLevels(result(60, 100), set('90', '60', 'lower'))).toMatchObject({
      outcome: 'at_or_beyond_alert',
    });
    expect(compareWithLevels(result(10, 100), set('90', '60', 'lower'))).toMatchObject({
      outcome: 'at_or_beyond_alert',
    });
  });

  it('compares the exact fraction, never the rounded rate', () => {
    // 1199 in 30000 is 3.99666…: it reads 4.00 to two places and is within an alert level of 4.
    const close = result(1199, 30000);
    expect(close.rate!.decimal).toBe('4.00');
    expect(compareWithLevels(close, set(null, '4'))).toMatchObject({ outcome: 'within' });
    expect(compareWithLevels(result(1200, 30000), set(null, '4'))).toMatchObject({ outcome: 'at_or_beyond_alert' });
  });

  it('never compares a result that states no rate, or one over less than the organization compares', () => {
    expect(compareWithLevels(result(1, 3, 'insufficient'), set('2', '4'))).toEqual({
      outcome: 'not_compared',
      notCompared: 'insufficient',
      target: null,
    });
    expect(compareWithLevels(result(1, 3, 'conflicting'), set('2', '4'))).toMatchObject({
      notCompared: 'conflicting',
    });
    // One in three flights reads 33.33 per 100; the organization compares results over at least 20 flights.
    expect(compareWithLevels(result(1, 3), set('2', '4', 'higher', '20'))).toEqual({
      outcome: 'not_compared',
      notCompared: 'below_least_exposure',
      target: null,
    });
    expect(compareWithLevels(result(1, 20), set('2', '4', 'higher', '20'))).toMatchObject({
      outcome: 'at_or_beyond_alert',
    });
    // A target alone: where the rate stands to it is said, and there is no alert level to compare with.
    expect(compareWithLevels(result(3, 100), set('2', null))).toEqual({
      outcome: 'not_compared',
      notCompared: 'no_alert_level',
      target: 'beyond',
    });
  });
});

describe('the levels in force on a day', () => {
  const row = (
    id: string,
    inForceFrom: string,
    recordedAt: string,
    alertLevel: string | null = '4',
  ): IndicatorLevels => ({
    id,
    definition: { id: 'test.indicator', version: 1 },
    inForceFrom,
    target: null,
    alertLevel,
    leastExposure: null,
    worse: 'higher',
    unit: { per: 100, label: 'per 100 flights' },
    exposureUnit: 'flights',
    tell: [],
    reason: 'Agreed at the fictional safety meeting.',
    setBy: { id: 'avery', name: 'Avery Example' },
    recordedAt,
  });
  const rows = [
    row('first', '2026-01-01', '2026-01-01T10:00:00.000Z'),
    row('corrected', '2026-01-01', '2026-01-02T10:00:00.000Z'),
    row('july', '2026-07-01', '2026-06-20T10:00:00.000Z'),
    row('ended', '2026-10-01', '2026-09-30T10:00:00.000Z', null),
  ];
  it('are the setting with the latest day on or before it, and of two for one day the one recorded later', () => {
    expect(levelsInForceOn(rows, '2025-12-31')).toBeUndefined();
    expect(levelsInForceOn(rows, '2026-01-01')?.id).toBe('corrected');
    expect(levelsInForceOn(rows, '2026-06-30')?.id).toBe('corrected');
    expect(levelsInForceOn(rows, '2026-07-01')?.id).toBe('july');
  });
  it('are none from the day of a setting with neither a target nor an alert level', () => {
    expect(levelsInForceOn(rows, '2026-09-30')?.id).toBe('july');
    expect(levelsInForceOn(rows, '2026-10-01')).toBeUndefined();
  });
});

describe('an indicator definition', () => {
  const spec = () => {
    const { digest: _digest, format: _format, exposure, ...rest } = lowReserveLandingsPer100FlightsV1();
    return { ...rest, exposure: { kind: exposure.kind, version: exposure.version, params: exposure.params } };
  };

  it('says which way is worse, and a higher rate is worse when it does not say', () => {
    registerStandardPacks();
    expect(indicatorWorse(lowReserveLandingsPer100FlightsV1())).toBe('higher');
    const lower = defineIndicator({ ...spec(), id: 'test.completed-checks-per-100-flights', worse: 'lower' });
    expect(indicatorDefinitionProblem(lower)).toBeUndefined();
    expect(indicatorWorse(lower)).toBe('lower');
    // Stating the direction is part of the definition: it is a different definition, with a digest of its own.
    expect(lower.digest).not.toBe(defineIndicator({ ...spec(), id: 'test.completed-checks-per-100-flights' }).digest);
  });

  it('no longer carries a limit of its own: levels are an organization’s', () => {
    registerStandardPacks();
    expect(() =>
      defineIndicator({ ...spec(), id: 'test.with-a-limit', limit: { rate: '4', label: 'Alert level' } } as never),
    ).toThrow(/must NOT have additional properties/);
  });

  it('keeps every shipped definition’s digest: none stated a limit and none states a direction', () => {
    registerStandardPacks();
    expect(
      Object.fromEntries(standardIndicators().map((entry) => [`${entry.id}@${entry.version}`, entry.digest])),
    ).toEqual({
      'demo-procedures.command-link-losses-per-flight-hour@1':
        'b91d7e5f8e1a8467b0a97c18751588056b9a3a5d25c2c7846bda25e1d878f766',
      'example-operations.low-reserve-landings-per-100-flights@1':
        '221691f6b7abc7fba1d61c52e89f1e6709e5e44559657c96eb7c1ae9b081b436',
      'example-operations.reserve-exceedances-per-flight-hour@1':
        '5c411ed8c80bb7e48a1781625353bd31945d991a5fab0b12dc0d3a594ca7d650',
      'example-airspace.excursions-per-flight-hour@1':
        'd7d0e0b3d068a61a61e43f4f92301d85a7af7490228727d232d2126cd22c87f0',
      'example-airspace.excursions-per-flight-hour@2':
        '8ec246849e8b307875adedccf075dbf9afbac161e178ea50884231f904555e1c',
      'example-crew.assignments-outside-limits-per-duty-period@1':
        'e8fcdb52fa96551d9b043274058a875804121363a8a28466d2bf63aa93ea4956',
      'example-weather.flights-with-wind-above-limit-in-flight@1':
        'd2ff86e1eeef322076d3f6d144141e339d1bacc2becd39f959039474fcbad890',
      'example-weather.wind-exceedances-per-100-flights@1':
        '78cf08ac21a493c2e6ed3f5489370d11cd99f41d6343f22d78280b4ae17a49b7',
      'example-weather.flights-with-wind-above-limit@1':
        '4591fee18369f32178173fd32c4b2e2df6b4926c18a760e5b34f1005253a4364',
    });
    for (const entry of standardIndicators()) expect(entry).not.toHaveProperty('worse');
  });
});

describe('the notice of a result at or beyond its alert level', () => {
  const content: NoticeContent = {
    version: 'notice.1',
    kind: 'indicator_level',
    event: 'indicator.alert',
    organization: { id: 'tenant-ridge', name: 'Example Ridge Survey', timeZone: 'America/Denver' },
    assigneeId: 'person-jordan',
    by: 'Avery Example',
    record: {
      label: 'Indicator',
      id: 'example-operations.low-reserve-landings-per-100-flights@1',
      reference: 'example-operations.low-reserve-landings-per-100-flights',
      title: 'Low-reserve landings per 100 flights',
      path: '/reports/indicators/example-operations.low-reserve-landings-per-100-flights/1',
    },
    indicator: {
      // The first quarter of 2026 in the organization's time zone.
      window: { start: '2026-01-01T07:00:00.000Z', end: '2026-04-01T06:00:00.000Z' },
      rate: '4.55 per 100 flights',
      counted: '2 in 44 flights',
      alertLevel: '4 per 100 flights',
      setBy: 'Avery Example',
      setAt: '2026-01-05T18:00:00.000Z',
    },
  };
  const sentence =
    'Avery Example recorded a result at or beyond its alert level: 4.55 per 100 flights for 1 January to 31 March 2026 (2 in 44 flights). The alert level is 4 per 100 flights, set by Avery Example on 5 January 2026.';

  it('says the measured rate, the level and who set it, with no verdict word', () => {
    expect(noticeSentence(content)).toBe(sentence);
    expect(noticeSentence(content, 'organization', 'Jordan Example')).toBe(sentence);
    expect(sentence).not.toMatch(/compliant|authori[sz]ed|no-go|unsafe|fail/i);
  });

  it('names the days a window covers in the organization’s time zone', () => {
    expect(noticeWindowDays(content.indicator!.window, 'America/Denver')).toBe('1 January to 31 March 2026');
    expect(
      noticeWindowDays({ start: '2025-12-01T07:00:00.000Z', end: '2026-03-01T07:00:00.000Z' }, 'America/Denver'),
    ).toBe('1 December 2025 to 28 February 2026');
    expect(
      noticeWindowDays({ start: '2026-03-02T07:00:00.000Z', end: '2026-03-03T07:00:00.000Z' }, 'America/Denver'),
    ).toBe('2 March 2026');
  });

  it('is an email that links to the indicator’s results, and a webhook call that carries the same facts', () => {
    const email = renderNoticeEmail(content, 'https://ledger.example.org');
    expect(email.subject).toBe(
      '[Example Ridge Survey] A result is at or beyond its alert level: Indicator example-operations.low-reserve-landings-per-100-flights',
    );
    expect(email.text).toContain(sentence);
    expect(email.text).toContain(
      'Open it in Ledger: https://ledger.example.org/reports/indicators/example-operations.low-reserve-landings-per-100-flights/1',
    );
    expect(email.text).toContain(
      'You get this email because you chose when a result of an indicator you are named for is at or beyond its alert level in Ledger.',
    );
    const body = noticeWebhookBody({ id: 'n1', createdAt: '2026-04-02T15:00:00.000Z' }, content, null);
    expect(body).toMatchObject({
      kind: 'indicator_level',
      event: 'indicator.alert',
      assigneeId: 'person-jordan',
      indicator: content.indicator,
    });
  });
});
