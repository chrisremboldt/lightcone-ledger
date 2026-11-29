import type { SmsHomeResponse } from '@ledger/contracts';
import { readingNeeds } from './report-periods.js';
import { PlaceLink } from './TopBar.js';

/**
 * The Safety home's entry for indicators whose most recently recorded compared result is at or beyond the alert level
 * the organization set (docs/design/indicator-levels.md). It states the measured rate, the level and who set it. It is
 * not a finding and carries no verdict: a person reads it and decides.
 */
export function IndicatorsAtAlert({ part }: { part: SmsHomeResponse['attention']['indicatorsAtAlert'] }) {
  if (!part) return null;
  if (!part.readable)
    return (
      <section className="safety-section sms-attention" aria-label="Indicators at their alert level">
        <div className="safety-section-heading">
          <h3>Indicators at their alert level</h3>
        </div>
        <p className="muted" data-testid="indicators-at-alert-not-readable">
          Not yours to read. Reading indicator results needs {readingNeeds[part.capability] ?? part.capability}.
        </p>
      </section>
    );
  if (!part.indicators.length) return null;
  return (
    <section className="safety-section sms-attention" aria-label="Indicators at their alert level">
      <div className="safety-section-heading">
        <h3>
          Indicators at their alert level <span className="sms-count sms-count--quiet">{part.indicators.length}</span>
        </h3>
      </div>
      <p className="muted">
        Each indicator whose last compared result is at or beyond the alert level your organization set. It is a
        recorded result for a person to read, not a finding.
      </p>
      <ul className="assurance-list" data-testid="indicators-at-alert">
        {part.indicators.map((entry) => (
          <li key={`${entry.definition.id}@${entry.definition.version}`}>
            <PlaceLink
              className="hazard-row sms-row"
              place={{
                section: 'reports',
                report: 'indicators',
                id: entry.definition.id,
                version: entry.definition.version,
              }}
            >
              <span>
                <strong>{entry.definition.title ?? entry.definition.id}</strong>
                <small>{entry.sentence}</small>
              </span>
              <span className="sms-row-facts">
                <span className="sms-row-action">Open its results →</span>
              </span>
            </PlaceLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
