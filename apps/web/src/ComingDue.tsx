import { useState, type FormEvent } from 'react';
import {
  dueDateWords,
  dueRestsOnWords,
  dueTotalWords,
  zonedMinute,
  type ComingDue,
  type ComingDueItem,
  type ComingDueQuery,
  type ComingDueUnknown,
  type NamedSubject,
} from '@ledger/contracts';
import type { LedgerClient } from '@ledger/contracts/client';
import { Badge, Button } from '@ledger/ui';
import { counted } from './format.js';
import { goTo, type Place } from './place.js';
import { recordSubjectKinds, type RecordSubjectKind } from './record-subject-kinds.js';
import { NotYours, PrintButton, Shown, useRead } from './ReportParts.js';
import { subjectLabel } from './subject-label.js';
import { PlaceLink } from './TopBar.js';

/**
 * What comes due (docs/design/coming-due.md): the latest results of the adopted rules that state a due date or total,
 * as the days and the total left. The API places them; these components only write what it answered. Nothing here is
 * a finding, and no words say whether an aircraft may fly.
 */

type Due = Extract<ComingDue['due'], { readable: true }>;
type Filters = { withinDays?: number; withinHours?: number };

const DUE_PLACE: Place = { section: 'records', pane: 'due' };
const HOME_ITEMS = 3;

const useComingDue = (client: LedgerClient, query: ComingDueQuery) =>
  useRead(() => client.comingDue(query), JSON.stringify(query));

/** A subject as a link to its file, where its kind has one under Records. */
function SubjectLink({ subject }: { subject: NamedSubject }) {
  const kind = recordSubjectKinds.find(([value]) => value === subject.kind)?.[0] as RecordSubjectKind | undefined;
  if (!kind) return <>{subjectLabel(subject)}</>;
  return (
    <PlaceLink place={{ section: 'records', pane: 'subjects', kind, id: subject.id }}>
      {subjectLabel(subject)}
    </PlaceLink>
  );
}

function ruleOf(entry: ComingDueItem | ComingDueUnknown, due: Due) {
  return due.rules.find((rule) => rule.adoptionId === entry.rule.adoptionId && rule.ruleId === entry.rule.ruleId);
}

function SubjectCell({ entry, link }: { entry: ComingDueItem | ComingDueUnknown; link: boolean }) {
  return (
    <th scope="row">
      {link ? <SubjectLink subject={entry.subject} /> : subjectLabel(entry.subject)}
      <small>
        {entry.subject.kind}
        {entry.readFor.length > 0 && <> on {entry.readFor.map((subject) => subjectLabel(subject)).join(', ')}</>}
      </small>
    </th>
  );
}

function RuleCell({ entry, due }: { entry: ComingDueItem | ComingDueUnknown; due: Due }) {
  const rule = ruleOf(entry, due);
  return (
    <td data-label="Rule">
      <span>
        {rule?.title ?? entry.rule.ruleId}
        {rule?.mode === 'shadow' && (
          <>
            {' '}
            <Badge tone="advisory">Proposed</Badge>
          </>
        )}
        {rule && <small>{rule.reference}</small>}
      </span>
    </td>
  );
}

function ItemRows({
  items,
  read,
  due,
  link,
}: {
  items: readonly ComingDueItem[];
  read: ComingDue;
  due: Due;
  link: boolean;
}) {
  return (
    <>
      {items.map((item) => {
        const rests = item.byTotal && dueRestsOnWords(item.byTotal, read.timeZone, counted);
        return (
          <tr
            key={`${item.evaluationId}`}
            data-testid="coming-due-item"
            data-subject={item.subject.id}
            data-passed={item.passed ? 'yes' : 'no'}
          >
            <SubjectCell entry={item} link={link} />
            <RuleCell entry={item} due={due} />
            <td data-label="By date">{item.byDate ? <span>{dueDateWords(item.byDate, counted)}</span> : null}</td>
            <td data-label="By hours or another total">
              {item.byTotal ? (
                <span>
                  {dueTotalWords(item.byTotal)}
                  {rests && <small>{rests}</small>}
                  {item.byTotal.now === null && <small>{item.reading}</small>}
                </span>
              ) : null}
            </td>
          </tr>
        );
      })}
    </>
  );
}

function ItemsTable({
  caption,
  items,
  read,
  due,
  link = true,
}: {
  caption: string;
  items: readonly ComingDueItem[];
  read: ComingDue;
  due: Due;
  link?: boolean;
}) {
  if (!items.length) return null;
  return (
    <div className="report-wide">
      <table className="report-numbers report-stacked coming-due" data-testid="coming-due-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Aircraft or part</th>
            <th scope="col">Rule</th>
            <th scope="col">By date</th>
            <th scope="col">By hours or another total</th>
          </tr>
        </thead>
        <tbody>
          <ItemRows items={items} read={read} due={due} link={link} />
        </tbody>
      </table>
    </div>
  );
}

function NotWorkedOut({ due, link = true }: { due: Due; link?: boolean }) {
  if (!due.notWorkedOut.length) return null;
  return (
    <div className="report-wide">
      <table className="report-numbers report-stacked coming-due" data-testid="coming-due-not-worked-out">
        <caption>
          Could not be worked out: {counted(due.notWorkedOut.length, 'item')}. Each says why, in the words of its rule’s
          latest result.
        </caption>
        <thead>
          <tr>
            <th scope="col">Aircraft or part</th>
            <th scope="col">Rule</th>
            <th scope="col">Why</th>
          </tr>
        </thead>
        <tbody>
          {due.notWorkedOut.map((entry) => (
            <tr key={entry.evaluationId} data-testid="coming-due-unknown" data-subject={entry.subject.id}>
              <SubjectCell entry={entry} link={link} />
              <RuleCell entry={entry} due={due} />
              <td data-label="Why">
                <span>{entry.reading}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const NO_RULE =
  'No rule your organization has adopted states when something is next due, so nothing is listed. A rule states it by reading a due date, a due total or a life limit.';

/** The sentence under a list: what it is, what it rests on and when it was read. */
function WhatThisIs({ read, due }: { read: ComingDue; due: Due }) {
  return (
    <p className="records-note" data-testid="coming-due-basis">
      From the latest results of {counted(due.rules.length, 'adopted rule')}, read{' '}
      <time dateTime={read.asOf}>{zonedMinute(read.asOf, read.timeZone)}</time> ({read.timeZone}). Hours and other
      totals are as of each rule’s latest result, from the records then on file. This is not a list of findings, and
      nothing here says whether an aircraft may fly.
    </p>
  );
}

function DueBody({ read, due, link }: { read: ComingDue; due: Due; link: boolean }) {
  const past = due.items.filter((item) => item.passed);
  const coming = due.items.filter((item) => !item.passed);
  if (!due.rules.length)
    return (
      <p className="records-note" data-testid="coming-due-no-rule">
        {NO_RULE}
      </p>
    );
  return (
    <>
      {!due.items.length && !due.notWorkedOut.length && (
        <p className="records-note" data-testid="coming-due-empty">
          {due.leftOut
            ? 'Nothing is due within what you asked for.'
            : 'Nothing is listed: no result of those rules is on file for this yet.'}
        </p>
      )}
      <ItemsTable
        caption={`Past what is on file as due: ${counted(past.length, 'item')}.`}
        items={past}
        read={read}
        due={due}
        link={link}
      />
      <ItemsTable
        caption={`Coming due: ${counted(coming.length, 'item')}, soonest first by date or by what is left.`}
        items={coming}
        read={read}
        due={due}
        link={link}
      />
      <NotWorkedOut due={due} link={link} />
      {due.leftOut > 0 && (
        <p className="records-note" data-testid="coming-due-left-out">
          {counted(due.leftOut, 'item')} further out {due.leftOut === 1 ? 'is' : 'are'} not listed.
        </p>
      )}
      {due.truncated && (
        <p className="records-note">More results are on file than one list places. Open one aircraft’s file.</p>
      )}
      <WhatThisIs read={read} due={due} />
    </>
  );
}

function FilterForm({ filters }: { filters: Filters }) {
  const [days, setDays] = useState(filters.withinDays === undefined ? '' : String(filters.withinDays));
  const [hours, setHours] = useState(filters.withinHours === undefined ? '' : String(filters.withinHours));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const number = (text: string) => (text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : undefined);
    const withinDays = number(days);
    const withinHours = number(hours);
    goTo({
      section: 'records',
      pane: 'due',
      ...(withinDays === undefined ? {} : { withinDays: Math.max(0, Math.round(withinDays)) }),
      ...(withinHours === undefined ? {} : { withinHours: Math.max(0, withinHours) }),
    });
  };
  return (
    <form className="report-period coming-due-filters" aria-label="Narrow the list" onSubmit={submit}>
      <label htmlFor="coming-due-days">Due within days</label>
      <input
        id="coming-due-days"
        type="number"
        min={0}
        step={1}
        inputMode="numeric"
        value={days}
        onChange={(event) => setDays(event.target.value)}
      />
      <label htmlFor="coming-due-hours">Or within hours in service</label>
      <input
        id="coming-due-hours"
        type="number"
        min={0}
        step="any"
        inputMode="decimal"
        value={hours}
        onChange={(event) => setHours(event.target.value)}
      />
      <Button type="submit">Show</Button>
      {(filters.withinDays !== undefined || filters.withinHours !== undefined) && (
        <PlaceLink place={DUE_PLACE}>Show everything</PlaceLink>
      )}
    </form>
  );
}

function filterSentence(filters: Filters): string | null {
  const within = [
    ...(filters.withinDays === undefined ? [] : [`within ${counted(filters.withinDays, 'day')} by date`]),
    ...(filters.withinHours === undefined ? [] : [`within ${counted(filters.withinHours, 'hour')} in service`]),
  ];
  return within.length ? `Showing what is due ${within.join(' or ')}. What has passed is always listed.` : null;
}

/** The whole list, at its own address under Records, with its two filters. */
export function ComingDuePage({ client, filters }: { client: LedgerClient; filters: Filters }) {
  const loaded = useComingDue(client, filters);
  const sentence = filterSentence(filters);
  return (
    <div className="report-page" data-testid="coming-due-page">
      <p className="thread-crumbs">Records / Coming due</p>
      <div className="thread-title">
        <h2>Coming due</h2>
        <div className="report-actions">
          <PrintButton />
        </div>
      </div>
      <p className="overview-purpose">
        What comes due next on each aircraft and part, by date and by hours in service or another total, from the rules
        your organization adopted that state it.
      </p>
      <FilterForm key={JSON.stringify(filters)} filters={filters} />
      {sentence && (
        <p className="records-note" data-testid="coming-due-filters">
          {sentence}
        </p>
      )}
      <Shown loaded={loaded} label="Reading what comes due">
        {(read) =>
          read.due.readable ? (
            <DueBody read={read} due={read.due} link />
          ) : (
            <NotYours part="What comes due" capability={read.due.capability} />
          )
        }
      </Shown>
    </div>
  );
}

/** On the Records home: the three soonest, and the way to the whole list. */
export function ComingDueCard({ client }: { client: LedgerClient }) {
  const loaded = useComingDue(client, {});
  return (
    <section className="coming-due-card" aria-label="Coming due" data-testid="coming-due-card">
      <h3>Coming due</h3>
      <Shown loaded={loaded} label="Reading what comes due">
        {(read) => {
          const { due } = read;
          if (!due.readable) return <NotYours part="What comes due" capability={due.capability} />;
          if (!due.rules.length)
            return (
              <p className="records-note" data-testid="coming-due-no-rule">
                {NO_RULE}
              </p>
            );
          const soonest = due.items.slice(0, HOME_ITEMS);
          const more = due.items.length - soonest.length;
          return (
            <>
              {soonest.length ? (
                <ItemsTable
                  caption={`The ${soonest.length === 1 ? 'soonest' : `${soonest.length} soonest`}, past due first.`}
                  items={soonest}
                  read={read}
                  due={due}
                />
              ) : (
                <p className="records-note" data-testid="coming-due-empty">
                  Nothing is listed yet: no result of those rules states a due date or total.
                </p>
              )}
              <p className="records-note" data-testid="coming-due-open">
                <PlaceLink place={DUE_PLACE}>Everything coming due</PlaceLink>
                {more > 0 && <>: {counted(more, 'more item')}</>}
                {due.notWorkedOut.length > 0 && (
                  <>
                    {more > 0 ? ', and ' : ': '}
                    {counted(due.notWorkedOut.length, 'item')} that could not be worked out
                  </>
                )}
                .
              </p>
            </>
          );
        }}
      </Shown>
    </section>
  );
}

/**
 * On a subject's file: the same list for that subject, with the parts whose rule read it. An organization that
 * adopted no rule stating what comes due has no such part of a file.
 */
export function SubjectComingDue({ client, subjectId }: { client: LedgerClient; subjectId: string }) {
  const loaded = useComingDue(client, { subject: subjectId });
  return (
    <Shown loaded={loaded} label="Reading what comes due">
      {(read) =>
        read.due.readable && !read.due.rules.length ? null : (
          <section aria-label="Coming due on this subject" data-testid="subject-coming-due">
            <h3>Coming due</h3>
            {read.due.readable ? (
              <>
                <DueBody read={read} due={read.due} link={false} />
                <p className="records-note">
                  <PlaceLink place={DUE_PLACE}>Everything coming due</PlaceLink>, for every aircraft and part.
                </p>
              </>
            ) : (
              <NotYours part="What comes due" capability={read.due.capability} />
            )}
          </section>
        )
      }
    </Shown>
  );
}
