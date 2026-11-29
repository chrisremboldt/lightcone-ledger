import { Type, type Static } from '@sinclair/typebox';
import { IndicatorDecimalPattern } from './indicators.js';

/**
 * A target and an alert level an organization sets for an indicator (docs/design/indicator-levels.md): a record of its
 * own, in force from a day, never changed. A recorded result is compared with the levels once, when it is recorded.
 */

const Id = Type.String({ minLength: 1, maxLength: 200 });
const Time = Type.String({ format: 'date-time' });
const Day = Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' });
const Decimal = Type.String({ pattern: IndicatorDecimalPattern });
const Closed = { additionalProperties: false } as const;
const PersonRef = Type.Object({ id: Id, name: Type.String() }, Closed);
const OptionalLevel = (description: string) => Type.Union([Decimal, Type.Null()], { description });

export const INDICATOR_LEVEL_LIMITS = { maxTold: 20, maxReasonLength: 1000, maxListed: 200 } as const;

export const indicatorWorseValues = ['higher', 'lower'] as const;
export type IndicatorWorse = (typeof indicatorWorseValues)[number];
const Worse = Type.Union(indicatorWorseValues.map((value) => Type.Literal(value)));

export const IndicatorLevelsParamsSchema = Type.Object(
  { indicatorId: Id, version: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }) },
  Closed,
);
export type IndicatorLevelsParams = Static<typeof IndicatorLevelsParamsSchema>;

export const IndicatorLevelsSetSchema = Type.Object(
  {
    inForceFrom: Type.String({
      ...Day,
      description: 'The day the levels are in force from, in the organization’s time zone.',
    }),
    target: Type.Optional(OptionalLevel('The target, in the rate’s own unit. Left out or null: no target.')),
    alertLevel: Type.Optional(
      OptionalLevel('The level at or beyond which people are told, in the rate’s own unit. Left out or null: none.'),
    ),
    leastExposure: Type.Optional(
      OptionalLevel(
        'The least exposure, in the exposure kind’s unit, below which a result is shown and not compared. Left out or null: every supported result is compared.',
      ),
    ),
    tell: Type.Optional(
      Type.Array(Id, {
        maxItems: INDICATOR_LEVEL_LIMITS.maxTold,
        uniqueItems: true,
        description: 'The people told when a result is at or beyond the alert level. Each must read indicator results.',
      }),
    ),
    reason: Type.String({ minLength: 1, maxLength: INDICATOR_LEVEL_LIMITS.maxReasonLength, pattern: '\\S' }),
    expectedLatest: Type.Union([Id, Type.Null()], {
      description:
        'The id of the newest levels the person was shown for this indicator, or null when shown none. If others were set meanwhile the command conflicts.',
    }),
  },
  {
    ...Closed,
    description:
      'Sets the levels of one indicator definition version from a day. With neither a target nor an alert level, the levels end from that day. Nothing already recorded is compared again. Needs sms:configure, by a person.',
  },
);
export type IndicatorLevelsSet = Static<typeof IndicatorLevelsSetSchema>;

export const IndicatorLevelsSchema = Type.Object(
  {
    id: Id,
    definition: Type.Object({ id: Id, version: Type.Integer({ minimum: 1 }) }, Closed),
    inForceFrom: Day,
    target: Type.Union([Decimal, Type.Null()]),
    alertLevel: Type.Union([Decimal, Type.Null()]),
    leastExposure: Type.Union([Decimal, Type.Null()]),
    worse: Worse,
    unit: Type.Object({ per: Type.Integer({ minimum: 1 }), label: Type.String() }, Closed),
    exposureUnit: Type.String({ description: 'What the exposure is counted in, in words, such as flights.' }),
    tell: Type.Array(PersonRef),
    reason: Type.String(),
    setBy: PersonRef,
    recordedAt: Time,
  },
  {
    ...Closed,
    description:
      'One setting of an indicator’s levels, as recorded. The direction and units are copied from the definition when it is written.',
  },
);
export type IndicatorLevels = Static<typeof IndicatorLevelsSchema>;

export const IndicatorLevelsListSchema = Type.Object(
  {
    definition: Type.Object(
      {
        id: Id,
        version: Type.Integer({ minimum: 1 }),
        title: Type.Union([Type.String(), Type.Null()]),
        worse: Type.Union([Worse, Type.Null()]),
        unitLabel: Type.Union([Type.String(), Type.Null()]),
        exposureUnit: Type.Union([Type.String(), Type.Null()]),
      },
      { ...Closed, description: 'As the registered definition states it; null where no registered one does.' },
    ),
    levels: Type.Array(IndicatorLevelsSchema, { maxItems: INDICATOR_LEVEL_LIMITS.maxListed }),
    inForceToday: Type.Union([Id, Type.Null()], {
      description: 'The id of the levels in force today in the organization’s time zone, or null when none are.',
    }),
    mayBeTold: Type.Array(PersonRef, {
      description:
        'The active people who may read indicator results, by name: those who can be named to be told. Listed only for a reader who may set the levels.',
    }),
    earlierVersion: Type.Union([IndicatorLevelsSchema, Type.Null()], {
      description:
        'When this version has no levels: the newest levels of the nearest earlier version of the indicator, to start from.',
    }),
  },
  {
    ...Closed,
    description:
      'Every setting of one indicator’s levels, newest first, including those a later one replaced. Needs evidence:read or sms:configure.',
  },
);
export type IndicatorLevelsList = Static<typeof IndicatorLevelsListSchema>;

export const IndicatorLevelsSetResponseSchema = Type.Object({ levels: IndicatorLevelsSchema, commandId: Id }, Closed);
export type IndicatorLevelsSetResponse = Static<typeof IndicatorLevelsSetResponseSchema>;

export const indicatorComparisonOutcomeValues = ['within', 'at_or_beyond_alert', 'not_compared'] as const;
export type IndicatorComparisonOutcome = (typeof indicatorComparisonOutcomeValues)[number];
export const indicatorNotComparedValues = [
  'insufficient',
  'conflicting',
  'below_least_exposure',
  'no_alert_level',
] as const;
export type IndicatorNotCompared = (typeof indicatorNotComparedValues)[number];
export const indicatorTargetStandingValues = ['better', 'at', 'beyond'] as const;
export type IndicatorTargetStanding = (typeof indicatorTargetStandingValues)[number];

export const IndicatorLevelComparisonSchema = Type.Object(
  {
    resultId: Id,
    levelsId: Id,
    outcome: Type.Union(indicatorComparisonOutcomeValues.map((value) => Type.Literal(value))),
    notCompared: Type.Union([...indicatorNotComparedValues.map((value) => Type.Literal(value)), Type.Null()], {
      description: 'Why a result was not compared with the alert level; null when it was.',
    }),
    target: Type.Union([...indicatorTargetStandingValues.map((value) => Type.Literal(value)), Type.Null()], {
      description:
        'Where the rate stands to the target: on its better side, at it or beyond it. Null when there is no target, the result states no rate or its exposure is below the least compared.',
    }),
    comparedAt: Time,
  },
  {
    ...Closed,
    description:
      'What one recorded result was compared with when it was recorded, and what the comparison said. Never worked out again: levels set later change no comparison.',
  },
);
export type IndicatorLevelComparison = Static<typeof IndicatorLevelComparisonSchema>;

/** An indicator whose most recently recorded compared result is at or beyond its alert level, for the Safety home. */
export const IndicatorAtAlertSchema = Type.Object(
  {
    definition: Type.Object(
      { id: Id, version: Type.Integer({ minimum: 1 }), title: Type.Union([Type.String(), Type.Null()]) },
      Closed,
    ),
    resultId: Id,
    window: Type.Object({ start: Time, end: Time }, Closed),
    rate: Type.Object({ decimal: Type.String(), label: Type.String() }, Closed),
    eventCount: Type.Integer({ minimum: 0 }),
    exposure: Type.Object({ decimal: Type.String(), unit: Type.String() }, Closed),
    alertLevel: Decimal,
    levelsId: Id,
    setBy: PersonRef,
    setAt: Time,
    recordedAt: Time,
    laterNotCompared: Type.Union(
      [
        Type.Object(
          { recordedAt: Time, reason: Type.Union(indicatorNotComparedValues.map((value) => Type.Literal(value))) },
          Closed,
        ),
        Type.Null(),
      ],
      { description: 'The newest result recorded after it that was not compared, and why; null when there is none.' },
    ),
    sentence: Type.String({ description: 'The entry in plain words.' }),
  },
  Closed,
);
export type IndicatorAtAlert = Static<typeof IndicatorAtAlertSchema>;
