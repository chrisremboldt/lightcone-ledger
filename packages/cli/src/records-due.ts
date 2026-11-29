import {
  COMING_DUE_LIMITS,
  dueDateWords,
  dueRestsOnWords,
  dueTotalWords,
  zonedMinute,
  type ComingDue,
  type ComingDueItem,
  type ComingDueQuery,
  type ComingDueUnknown,
} from '@ledger/contracts';
import { UsageError, type Context, type Output } from './commands.js';
import { plural, subjectWords } from './format.js';

/**
 * What comes due (docs/design/coming-due.md): the API places the latest results of the adopted rules that state a due
 * time or total; this prints them as a person reads them. Nothing is evaluated, stored or sent.
 */

export interface RecordsDueOptions {
  withinDays?: string;
  withinHours?: string;
  subject?: string;
}

function distance(text: string | undefined, flag: string, whole: boolean): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  const valid = whole ? /^[0-9]{1,6}$/.test(text) : /^[0-9]{1,6}(\.[0-9]{1,3})?$/.test(text);
  if (!valid || value > COMING_DUE_LIMITS.within)
    throw new UsageError(
      `${flag} is a number of ${whole ? 'whole days' : 'hours'}, such as ${whole ? '30' : '25'}: ${text}`,
    );
  return value;
}

export function dueQuery(options: RecordsDueOptions): ComingDueQuery {
  const withinDays = distance(options.withinDays, '--within-days', true);
  const withinHours = distance(options.withinHours, '--within-hours', false);
  if (options.subject !== undefined && !options.subject.trim()) throw new UsageError('--subject is one id.');
  return {
    ...(withinDays === undefined ? {} : { withinDays }),
    ...(withinHours === undefined ? {} : { withinHours }),
    ...(options.subject === undefined ? {} : { subject: options.subject }),
  };
}

type Due = Extract<ComingDue['due'], { readable: true }>;

function heading(entry: ComingDueItem | ComingDueUnknown, due: Due): string[] {
  const rule = due.rules.find((item) => item.adoptionId === entry.rule.adoptionId && item.ruleId === entry.rule.ruleId);
  const readFor = entry.readFor.length ? `, on ${entry.readFor.map(subjectWords).join(', ')}` : '';
  return [
    `  ${subjectWords(entry.subject)} (${entry.subject.kind}${readFor})`,
    `    ${rule?.title ?? entry.rule.ruleId}${rule?.mode === 'shadow' ? ' (adopted to propose only)' : ''}`,
  ];
}

function itemLines(item: ComingDueItem, read: ComingDue, due: Due): string[] {
  const rests = item.byTotal && dueRestsOnWords(item.byTotal, read.timeZone, plural);
  return [
    ...heading(item, due),
    ...(item.byDate ? [`    By date: ${dueDateWords(item.byDate, plural)}.`] : []),
    ...(item.byTotal ? [`    By total: ${dueTotalWords(item.byTotal)}.`] : []),
    ...(rests ? [`    ${rests}`] : []),
    ...(item.byTotal && item.byTotal.now === null ? [`    ${item.reading}`] : []),
    `    As of the rule's latest result, ${zonedMinute(item.evaluatedAt, read.timeZone)}.`,
  ];
}

function filterWords(read: ComingDue): string[] {
  const { withinDays, withinHours, subject } = read.filters;
  const within = [
    ...(withinDays === null ? [] : [`within ${plural(withinDays, 'day')} by date`]),
    ...(withinHours === null ? [] : [`within ${plural(withinHours, 'hour')} in service`]),
  ];
  return [
    ...(subject === null ? [] : [`Only ${subject}, and what its rules read it for.`]),
    ...(within.length ? [`Only what is due ${within.join(' or ')}; what has passed is always listed.`] : []),
  ];
}

export async function recordsDue(context: Context, options: RecordsDueOptions): Promise<Output> {
  const read = await context.client.comingDue(dueQuery(options));
  const asOf = `${zonedMinute(read.asOf, read.timeZone)} (${read.timeZone})`;
  const { due } = read;
  if (!due.readable)
    return {
      data: read,
      lines: [
        `What comes due, as of ${asOf}.`,
        `What comes due: not this credential's to read. Reading it needs ${due.capability}.`,
      ],
    };
  if (!due.rules.length)
    return {
      data: read,
      lines: [
        `What comes due, as of ${asOf}.`,
        'No rule your organization has adopted states when something is next due, so nothing is listed.',
        'A rule states it by reading a due date, a due total or a life limit: see examples/maintenance-program.',
      ],
    };
  const past = due.items.filter((item) => item.passed);
  const coming = due.items.filter((item) => !item.passed);
  const part = (title: string, items: readonly ComingDueItem[]) =>
    items.length ? ['', title, ...items.flatMap((item) => itemLines(item, read, due))] : [];
  return {
    data: read,
    lines: [
      `What comes due, as of ${asOf}, from the latest results of ${plural(due.rules.length, 'adopted rule')}.`,
      'This is not a list of findings, and nothing here says whether an aircraft may fly.',
      ...filterWords(read),
      ...(due.items.length || due.notWorkedOut.length
        ? []
        : ['', 'Nothing is listed: no result of those rules is on file for this yet.']),
      ...part('Past what is on file as due', past),
      ...part('Coming due, soonest first by date or by what is left', coming),
      ...(due.notWorkedOut.length
        ? [
            '',
            'Could not be worked out',
            ...due.notWorkedOut.flatMap((entry) => [...heading(entry, due), `    ${entry.reading}`]),
          ]
        : []),
      ...(due.leftOut
        ? ['', `${plural(due.leftOut, 'item')} further out ${due.leftOut === 1 ? 'is' : 'are'} not listed.`]
        : []),
      ...(due.truncated ? ['', 'More results are on file than one list places. Narrow it with --subject.'] : []),
    ],
  };
}
