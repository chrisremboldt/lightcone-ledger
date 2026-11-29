import { useState, type FormEvent } from 'react';
import type { LedgerClient } from '@ledger/contracts/client';
import type { IndicatorLevelsList, IndicatorLevelsSet } from '@ledger/contracts';
import { Button, Notice } from '@ledger/ui';
import { ctDay, errorMessage } from './format.js';
import { Shown, useRead } from './ReportParts.js';

/**
 * Setting an indicator's target and alert level (docs/design/indicator-levels.md), for a person who may configure
 * safety records. A setting is in force from a day and is never changed: a correction is another setting.
 */

const decimal = /^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$/;
const plain = (value: string | null) =>
  value === null ? '' : value.includes('.') ? value.replace(/\.?0+$/, '') : value;

function LevelsFields({ client, list, onSet }: { client: LedgerClient; list: IndicatorLevelsList; onSet: () => void }) {
  // The newest setting by when it was recorded is what the next one is checked against.
  const latest = [...list.levels].sort((left, right) => right.recordedAt.localeCompare(left.recordedAt))[0] ?? null;
  const start = list.levels.find((entry) => entry.id === list.inForceToday) ?? latest ?? list.earlierVersion;
  const [inForceFrom, setInForceFrom] = useState(() => ctDay(Date.now()));
  const [target, setTarget] = useState(plain(start?.target ?? null));
  const [alertLevel, setAlertLevel] = useState(plain(start?.alertLevel ?? null));
  const [leastExposure, setLeastExposure] = useState(plain(start?.leastExposure ?? null));
  const [tell, setTell] = useState<string[]>(
    (start?.tell ?? []).map((person) => person.id).filter((id) => list.mayBeTold.some((person) => person.id === id)),
  );
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const unit = list.definition.unitLabel ?? '';
  const higher = list.definition.worse !== 'lower';

  async function save(event: FormEvent) {
    event.preventDefault();
    const number = (text: string) => (text.trim() ? text.trim() : null);
    const values = [number(target), number(alertLevel), number(leastExposure)];
    if (values.some((value) => value !== null && !decimal.test(value))) {
      setFailure('Write each level as a plain number, such as 2 or 2.5.');
      return;
    }
    setPending(true);
    setFailure(null);
    const body: IndicatorLevelsSet = {
      inForceFrom,
      target: values[0]!,
      alertLevel: values[1]!,
      leastExposure: values[2]!,
      tell,
      reason: reason.trim(),
      expectedLatest: latest?.id ?? null,
    };
    try {
      await client.setIndicatorLevels(list.definition.id, list.definition.version, body, key);
      setKey(crypto.randomUUID());
      setReason('');
      onSet();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="action-form safety-form" aria-label="Set the levels" onSubmit={(event) => void save(event)}>
      <p className="safety-form-note" data-testid="indicator-worse">
        For this indicator a {higher ? 'higher' : 'lower'} rate is worse. Levels are in the rate’s own unit
        {unit ? `, ${unit}` : ''}.
      </p>
      {!list.levels.length && list.earlierVersion && (
        <p className="safety-form-note">
          This version has no levels yet. The fields start from those of version{' '}
          {list.earlierVersion.definition.version}.
        </p>
      )}
      <label htmlFor="levels-from">In force from</label>
      <input
        id="levels-from"
        type="date"
        value={inForceFrom}
        onChange={(event) => setInForceFrom(event.target.value)}
        required
      />
      <label htmlFor="levels-target">Target (optional)</label>
      <input
        id="levels-target"
        inputMode="decimal"
        value={target}
        onChange={(event) => setTarget(event.target.value)}
      />
      <label htmlFor="levels-alert">Alert level (optional)</label>
      <input
        id="levels-alert"
        inputMode="decimal"
        value={alertLevel}
        onChange={(event) => setAlertLevel(event.target.value)}
      />
      <p className="safety-form-note">
        A result at or beyond the alert level is listed on the Safety home, and the people you name below are told once.
        With neither a target nor an alert level, the levels end from that day.
      </p>
      <label htmlFor="levels-least">
        Compare only results over at least this many {list.definition.exposureUnit ?? 'units of exposure'} (optional)
      </label>
      <input
        id="levels-least"
        inputMode="decimal"
        value={leastExposure}
        onChange={(event) => setLeastExposure(event.target.value)}
      />
      <p className="safety-form-note">A result over less is shown and drawn, and is not compared with the levels.</p>
      <fieldset>
        <legend>Told at the alert level</legend>
        {list.mayBeTold.length === 0 && (
          <p className="safety-form-note">Nobody in your organization may read indicator results yet.</p>
        )}
        {list.mayBeTold.map((person) => (
          <label key={person.id} className="safety-report-named">
            <input
              type="checkbox"
              checked={tell.includes(person.id)}
              onChange={(event) =>
                setTell((before) =>
                  event.target.checked ? [...before, person.id] : before.filter((id) => id !== person.id),
                )
              }
            />
            {person.name}
          </label>
        ))}
      </fieldset>
      <label htmlFor="levels-reason">Why these levels</label>
      <textarea
        id="levels-reason"
        rows={2}
        maxLength={1000}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        required
      />
      <p className="safety-form-note">
        Results already recorded are not compared again. A result recorded from now on is compared once, with the levels
        in force on the last day of its window.
      </p>
      {failure && (
        <Notice tone="alert" title="The levels were not set">
          {failure}
        </Notice>
      )}
      <Button kind="primary" type="submit" disabled={pending}>
        {pending ? 'Setting…' : 'Set the levels'}
      </Button>
    </form>
  );
}

/** The form, folded until opened. It reads the settings itself, so it is checked against the newest one. */
export function IndicatorLevelsForm({
  client,
  id,
  version,
  onSet,
}: {
  client: LedgerClient;
  id: string;
  version: number;
  onSet: () => void;
}) {
  const [round, setRound] = useState(0);
  const loaded = useRead<IndicatorLevelsList>(() => client.indicatorLevels(id, version), `${id}@${version}#${round}`);
  return (
    <details className="report-levels-form" data-testid="indicator-levels-form">
      <summary>Set a target and an alert level</summary>
      <Shown loaded={loaded} label="Reading the levels">
        {(list) => (
          <LevelsFields
            key={round}
            client={client}
            list={list}
            onSet={() => {
              setRound((value) => value + 1);
              onSet();
            }}
          />
        )}
      </Shown>
    </details>
  );
}
