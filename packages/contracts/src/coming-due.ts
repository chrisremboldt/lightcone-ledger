import { Type, type Static } from '@sinclair/typebox';
import { zonedMinute } from './report-csv.js';
import { NamedSubjectSchema } from './rule-evaluations.js';

/**
 * What comes due (docs/design/coming-due.md): for each subject and each adopted rule that states a due time or a due
 * total, how far off it is, from the rule's latest result. Made when it is read; stored nowhere; not a finding.
 */

const Id = Type.String({ minLength: 1, maxLength: 200 });
const Time = Type.String({ format: 'date-time' });
const Day = Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' });
const Closed = { additionalProperties: false } as const;

export const COMING_DUE_LIMITS = {
  /** The most results of rules one read places; more are counted as left out, and the answer says so. */
  results: 5000,
  /** The greatest distance a filter takes, in days and in hours. */
  within: 100_000,
} as const;

/** The unit of a total counted in hours, as the record types and rules state it. */
export const HOURS_UNIT = 'h';

export const ComingDueQuerySchema = Type.Object(
  {
    withinDays: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: COMING_DUE_LIMITS.within,
        description: 'Keep what is due by date within this many days from today, in the organization’s time zone.',
      }),
    ),
    withinHours: Type.Optional(
      Type.Number({
        minimum: 0,
        maximum: COMING_DUE_LIMITS.within,
        description: 'Keep what is due at a total counted in hours with at most this many hours left.',
      }),
    ),
    subject: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          'One subject, by the organization’s own id or Ledger’s: its own items, and those whose rule read it, such as the parts installed on an aircraft.',
      }),
    ),
  },
  Closed,
);
export type ComingDueQuery = Static<typeof ComingDueQuerySchema>;

const DueRuleSchema = Type.Object(
  {
    adoptionId: Id,
    mode: Type.Union([Type.Literal('active'), Type.Literal('shadow')], {
      description: 'shadow: the organization adopted the pack to propose only.',
    }),
    packId: Id,
    packVersion: Type.Integer({ minimum: 1 }),
    packTitle: Type.String(),
    ruleId: Id,
    title: Type.String(),
    subjectKind: Type.String({ description: 'The kind of subject the rule is asked about.' }),
    reference: Type.String({ description: 'How the rule’s source text is cited.' }),
    text: Type.String({ description: 'The text the rule quotes.' }),
  },
  { ...Closed, description: 'An adopted rule whose check states when something is next due.' },
);
export type ComingDueRule = Static<typeof DueRuleSchema>;

const RuleOfItemSchema = Type.Object(
  { adoptionId: Id, packId: Id, ruleId: Id },
  { ...Closed, description: 'The rule the item comes from, among the answer’s rules.' },
);

const ByDateSchema = Type.Object(
  {
    dueAt: Time,
    dueOn: Type.String({ ...Day, description: 'The due day in the organization’s time zone.' }),
    days: Type.Integer({
      description: 'Calendar days from today to the due day in the organization’s time zone; negative once it passed.',
    }),
    passed: Type.Boolean({ description: 'The due time is before now.' }),
  },
  Closed,
);

const ByTotalSchema = Type.Object(
  {
    due: Type.Number({ description: 'The total at which it is due.' }),
    now: Type.Union([Type.Number(), Type.Null()], {
      description: 'The total the rule’s latest result derived; null when it could not derive one.',
    }),
    left: Type.Union([Type.Number(), Type.Null()], {
      description: 'The due total less the total now; negative once past it; null when the total was not derived.',
    }),
    passed: Type.Boolean({ description: 'The rule’s result reads the total as having reached what is due.' }),
    unit: Type.Union([Type.String(), Type.Null()], { description: 'The unit the rule states its quantities in.' }),
    describes: Type.Union([Type.String(), Type.Null()], {
      description: 'What the total measures, in the rule’s words, such as "in service".',
    }),
    restsOn: Type.Union(
      [
        Type.Object(
          {
            openingAt: Type.Union([Time, Type.Null()], {
              description: 'The time of the record that carries the opening total the result read.',
            }),
            added: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()], {
              description: 'How many later records the result added to it; null when the result does not count them.',
            }),
            latestAddedAt: Type.Union([Time, Type.Null()], {
              description: 'The time of the latest later record the result read for the total; null when it read none.',
            }),
          },
          Closed,
        ),
        Type.Null(),
      ],
      { description: 'What the total now rests on; null when the result derived none.' },
    ),
  },
  Closed,
);

const ItemBase = {
  subject: NamedSubjectSchema,
  readFor: Type.Array(NamedSubjectSchema, {
    description: 'The other subjects the rule read for this one, such as the aircraft a part is installed on.',
  }),
  rule: RuleOfItemSchema,
  evaluationId: Id,
  evaluatedAt: Type.String({
    format: 'date-time',
    description: 'When the rule last read the records: every total is as of then.',
  }),
  reading: Type.String({ description: 'The result’s own sentence.' }),
};

export const ComingDueItemSchema = Type.Object(
  {
    ...ItemBase,
    byDate: Type.Union([ByDateSchema, Type.Null()]),
    byTotal: Type.Union([ByTotalSchema, Type.Null()]),
    passed: Type.Boolean({ description: 'The due time or the due total has passed.' }),
  },
  Closed,
);
export type ComingDueItem = Static<typeof ComingDueItemSchema>;

export const ComingDueUnknownSchema = Type.Object(
  { ...ItemBase, reasonCode: Type.String() },
  {
    ...Closed,
    description:
      'A result that states neither a due time nor a due total. Its reading says why, in the result’s own words.',
  },
);
export type ComingDueUnknown = Static<typeof ComingDueUnknownSchema>;

export const ComingDueSchema = Type.Object(
  {
    asOf: Time,
    today: Type.String({ ...Day, description: 'Today in the organization’s time zone.' }),
    timeZone: Type.String(),
    filters: Type.Object(
      {
        withinDays: Type.Union([Type.Integer(), Type.Null()]),
        withinHours: Type.Union([Type.Number(), Type.Null()]),
        subject: Type.Union([Type.String(), Type.Null()]),
      },
      Closed,
    ),
    due: Type.Union(
      [
        Type.Object(
          {
            readable: Type.Literal(true),
            rules: Type.Array(DueRuleSchema, {
              description:
                'The rules of the adoptions in effect whose check states when something is next due. Empty when the organization adopted none.',
            }),
            items: Type.Array(ComingDueItemSchema, {
              description:
                'Past due first; then by how soon, each item at its better place by date or by what is left of its total.',
            }),
            notWorkedOut: Type.Array(ComingDueUnknownSchema, {
              description: 'What could not be worked out, by subject. Listed whatever the distance filters.',
            }),
            leftOut: Type.Integer({ minimum: 0, description: 'Items the distance filters left out.' }),
            truncated: Type.Boolean({
              description: 'More results are on file than one read places; narrow it to one subject.',
            }),
          },
          Closed,
        ),
        Type.Object(
          {
            readable: Type.Literal(false),
            capability: Type.String({ description: 'What reading this needs, which the reader does not hold.' }),
          },
          Closed,
        ),
      ],
      { description: 'What comes due, or that the reader may not read it, which is never shown as an empty list.' },
    ),
  },
  {
    ...Closed,
    description:
      'What comes due, from the latest result of each adopted rule that states a due time or total. Not findings: nothing here says whether an aircraft may fly.',
  },
);
export type ComingDue = Static<typeof ComingDueSchema>;

/** "58 h", "4 cycles": a total in the unit its rule states, to at most two decimal places. */
export function dueQuantity(value: number, unit: string | null): string {
  const rounded = String(Math.round(value * 100) / 100);
  return unit ? `${rounded} ${unit}` : rounded;
}

/** "3 days", "1 record": a count with its word, as each screen's own helper writes it. */
type Counted = (count: number, one: string) => string;

/** How far off a due day is, as what is on file: "due 2027-01-28, in 60 days", "was due 2026-11-26, 3 days ago". */
export function dueDateWords(byDate: NonNullable<ComingDueItem['byDate']>, counted: Counted): string {
  if (byDate.days === 0) return `${byDate.passed ? 'was due' : 'due'} today, ${byDate.dueOn}`;
  return byDate.passed
    ? `was due ${byDate.dueOn}, ${counted(-byDate.days, 'day')} ago`
    : `due ${byDate.dueOn}, in ${counted(byDate.days, 'day')}`;
}

/** What is left of a total: "58 h left: 102 h in service, due at 160 h"; "past by 1 h: 201 h in service, was due at 200 h". */
export function dueTotalWords(byTotal: NonNullable<ComingDueItem['byTotal']>): string {
  const stated = (value: number) => dueQuantity(value, byTotal.unit);
  if (byTotal.now === null || byTotal.left === null)
    return `due at ${stated(byTotal.due)}; the total now could not be worked out`;
  const now = `${stated(byTotal.now)}${byTotal.describes ? ` ${byTotal.describes}` : ''}`;
  if (!byTotal.passed) return `${stated(byTotal.left)} left: ${now}, due at ${stated(byTotal.due)}`;
  const past = byTotal.left < 0 ? `past by ${stated(-byTotal.left)}` : 'none left';
  return `${past}: ${now}, was due at ${stated(byTotal.due)}`;
}

/**
 * What a total rests on, in the organization's time zone. A total nothing later was read for is as of its opening
 * total, and the sentence says so. Null when the result derived no total.
 */
export function dueRestsOnWords(
  byTotal: NonNullable<ComingDueItem['byTotal']>,
  timeZone: string,
  counted: Counted,
): string | null {
  const rests = byTotal.restsOn;
  if (!rests?.openingAt) return null;
  const from = `Counted from the total on file at ${zonedMinute(rests.openingAt, timeZone)}`;
  if (!rests.latestAddedAt) return `${from}. No later record is counted, so the figure is as of that total.`;
  const since = rests.added === null ? 'the records since' : `${counted(rests.added, 'record')} since`;
  return `${from} and ${since}, the latest at ${zonedMinute(rests.latestAddedAt, timeZone)}.`;
}
