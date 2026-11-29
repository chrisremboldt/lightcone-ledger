import { useState, type FormEvent } from 'react';
import type { Principal, SafetyReportCounts } from '@ledger/contracts';
import type { LedgerClient } from '@ledger/contracts/client';
import { Button, Notice } from '@ledger/ui';
import { time, timeZoneLabel } from './format.js';
import { goTo, type Place } from './place.js';
import { PrintButton, Shown, useRead } from './ReportParts.js';
import { monthLabel } from './report-charts.js';
import { readingNeeds } from './report-periods.js';
import { PlaceLink } from './TopBar.js';

// Safety reports by classification and month (docs/design/report-classification.md). The counts are of confidential
// safety reports: only a person cleared to read reports is shown them, each reading is retained, and the page has no
// download. Anyone else is told the page is not theirs to read, and nothing is asked of the API for them.

const CAPABILITY = 'sms:report:read';
const page = (from?: string, until?: string): Place => ({
  section: 'reports',
  report: 'safety-reports',
  ...(from && until ? { from, until } : {}),
});

export function mayReadReportCounts(principal: Pick<Principal, 'capabilities'> | null): boolean {
  return Boolean(principal?.capabilities.includes(CAPABILITY));
}

/** What the page and the list of reports say to a person who may not read the counts: never a number. */
export function ReportCountsNotYours() {
  return (
    <p className="records-note report-not-yours" data-testid="report-counts-not-readable">
      Safety reports by classification: not yours to read. Reading them needs {readingNeeds[CAPABILITY]}.
    </p>
  );
}

export function SafetyReportCountsPage({
  client,
  principal,
  from,
  until,
}: {
  client: LedgerClient;
  principal: Principal | null;
  from?: string;
  until?: string;
}) {
  return (
    <>
      <p className="thread-crumbs">Reports / Safety reports by classification</p>
      <div className="thread-title">
        <h2>Safety reports by classification</h2>
        {mayReadReportCounts(principal) && <PrintButton />}
      </div>
      {mayReadReportCounts(principal) ? (
        <CountsRead client={client} from={from} until={until} />
      ) : principal ? (
        <Notice tone="neutral" title="Not yours to read">
          <ReportCountsNotYours />
          Ask the person who manages authority in your organization. A person cleared to read safety reports decides
          what to tell the organization about them.
        </Notice>
      ) : null}
    </>
  );
}

function CountsRead({ client, from, until }: { client: LedgerClient; from?: string; until?: string }) {
  const query = from && until ? `?from=${from}&until=${until}` : '';
  const loaded = useRead(
    () => client.request<SafetyReportCounts>(`/v1/reports/safety-reports${query}`, { cache: 'no-store' }),
    `${from ?? ''}/${until ?? ''}`,
  );
  return (
    <Shown loaded={loaded} label="Counting safety reports">
      {(counts) => <CountsView counts={counts} />}
    </Shown>
  );
}

function CountsView({ counts }: { counts: SafetyReportCounts }) {
  const { period, months } = counts;
  const [first, setFirst] = useState(period.from);
  const [last, setLast] = useState(period.until);
  const span = `${monthLabel(period.from)} to ${monthLabel(period.until)}`;
  return (
    <div data-testid="safety-report-counts">
      <p className="report-confidential" data-testid="report-counts-confidential">
        These are counts of confidential safety reports, for the people cleared to read them. This reading is retained.
      </p>
      <p className="report-made">
        Made {time(counts.computedAt, true)} {timeZoneLabel()}. Reports received from {span}, months in{' '}
        {period.timeZone}, each counted in the month it was received and under its latest classification. A report with
        two classifications is counted under both, so the rows can add up to more than the reports received.
      </p>
      <form
        className="report-period-days"
        aria-label="Choose the months"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (first <= last) goTo(page(first, last));
        }}
      >
        <label>
          First month <input type="month" value={first} onChange={(event) => setFirst(event.target.value)} />
        </label>
        <label>
          Last month <input type="month" value={last} onChange={(event) => setLast(event.target.value)} />
        </label>
        <Button type="submit" disabled={!first || !last || first > last}>
          Show these months
        </Button>
        <PlaceLink className="button button--quiet" place={page()}>
          The last twelve months
        </PlaceLink>
      </form>
      {counts.total.reports === 0 ? (
        <p className="records-note">No safety report was received in these months.</p>
      ) : (
        <div className="records-table-scroll">
          <table className="report-numbers" aria-label={`Safety reports by classification, ${span}`}>
            <thead>
              <tr>
                <th scope="col">Classification</th>
                {months.map((month) => (
                  <th scope="col" key={month}>
                    {monthLabel(month)}
                  </th>
                ))}
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {counts.classifications.map((entry) => (
                <tr key={entry.id} data-testid="classification-count">
                  <th scope="row">
                    {entry.label}
                    {!entry.offered && <small>No longer offered</small>}
                  </th>
                  {entry.reports.map((count, at) => (
                    <td key={months[at]}>{count}</td>
                  ))}
                  <td>{entry.total}</td>
                </tr>
              ))}
              <tr data-testid="unclassified-count">
                <th scope="row">Not classified</th>
                {counts.unclassified.map((count, at) => (
                  <td key={months[at]}>{count}</td>
                ))}
                <td>{counts.total.unclassified}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr data-testid="received-count">
                <th scope="row">Reports received</th>
                {counts.reports.map((count, at) => (
                  <td key={months[at]}>{count}</td>
                ))}
                <td>{counts.total.reports}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className="records-note">
        To see the reports behind a number, open the safety reports and read each one:{' '}
        <PlaceLink place={{ section: 'safety', view: 'reports' }}>Safety reports</PlaceLink>. This page has no download.
      </p>
    </div>
  );
}
