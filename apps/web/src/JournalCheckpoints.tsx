import { useEffect, useRef, useState } from 'react';
import type { LedgerClient } from '@ledger/contracts/client';
import type { JournalCheckpoint, JournalProofResponse, JournalStatusResponse } from '@ledger/contracts';
import { Button, Notice, Spinner } from '@ledger/ui';
import { time, timeZoneLabel } from './format.js';
import { plainError, saveBytes } from './sms-labels.js';

/**
 * Signed checkpoints of the organization's journal (docs/design/journal-checkpoints.md): where they stand, each one
 * as a file to keep somewhere the Ledger server cannot write, and the proof issued beside an export. Every state is
 * said in words, and a deployment with no signing key says so.
 */

const when = (value: string) => `${time(value, true)} ${timeZoneLabel()}`;
/**
 * A statement the API composed, with each instant it states shown in the organization's time zone: the API writes
 * instants in UTC, for any client, and a screen never shows one raw.
 */
const inWords = (statement: string, ...instants: (string | null | undefined)[]) =>
  instants.reduce<string>((words, instant) => (instant ? words.replaceAll(instant, when(instant)) : words), statement);
const entries = (count: string) => `${count} ${count === '1' ? 'entry' : 'entries'}`;
const text = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

/** A checkpoint in words: what it counts, when the deployment says it signed it, and its time from outside. */
function CheckpointWords({ checkpoint }: { checkpoint: JournalCheckpoint }) {
  return (
    <>
      {entries(checkpoint.treeSize)}, signed {when(checkpoint.signedAt)}.{' '}
      {inWords(checkpoint.timestamp.statement, checkpoint.timestamp.time)}
    </>
  );
}

/**
 * Where an export's journal proof stands, with the proof to save beside the export once a checkpoint covers it. The
 * read is asked for when the line is shown, so it is shown only for an export that exists.
 */
export function JournalProofLine({
  read,
  filename,
}: {
  /** Reads the export's proof: `client.findingPacketJournalProof(id)` or `client.recordProductionJournalProof(id)`. */
  read: () => Promise<JournalProofResponse>;
  /** The name the proof is saved under, beside the export. */
  filename: string;
}) {
  const [answer, setAnswer] = useState<JournalProofResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  // The read is a new function on each render; the line reads again only for another export or when asked to.
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    let stopped = false;
    reader.current().then(
      (response) => {
        if (stopped) return;
        setAnswer(response);
        setError(null);
      },
      (failure) => !stopped && setError(plainError(failure).message),
    );
    return () => {
      stopped = true;
    };
  }, [filename, asked]);
  if (error)
    return (
      <p className="records-note" data-testid="journal-proof">
        Journal proof: it could not be read. {error}
      </p>
    );
  if (!answer) return <Spinner label="Reading where the journal proof stands" />;
  const proof = answer.proof;
  return (
    <div data-testid="journal-proof" data-state={answer.state}>
      <p className="records-note">
        <strong>Journal checkpoint.</strong> {answer.state === 'none' && answer.statement}
        {answer.state === 'waiting' &&
          'Waiting for the checkpoint that covers this export. One is signed within about a minute.'}
        {proof && (
          <>
            Under the checkpoint of {entries(proof.checkpoint.treeSize)} signed {when(proof.checkpoint.signedAt)}. The
            time is this deployment’s own statement.{' '}
            {answer.timestamp && inWords(answer.timestamp.statement, answer.timestamp.time)}
          </>
        )}
      </p>
      {answer.state === 'waiting' && (
        <Button type="button" onClick={() => setAsked((value) => value + 1)}>
          Check again
        </Button>
      )}
      {proof && (
        <>
          <Button type="button" onClick={() => saveBytes(text(proof), filename, 'application/json')}>
            Download journal proof
          </Button>
          <p className="records-note">
            Keep the proof beside the export. Whoever checks them needs the deployment’s public key from you by another
            route; the verifier then shows that the export and its journal entries are under this checkpoint.
          </p>
        </>
      )}
    </div>
  );
}

/** The organization's checkpoints: where they stand, any refusal, and each as a file to keep outside the deployment. */
export function JournalCheckpointsPanel({ client }: { client: LedgerClient }) {
  const [status, setStatus] = useState<JournalStatusResponse | null>(null);
  const [checkpoints, setCheckpoints] = useState<JournalCheckpoint[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let stopped = false;
    Promise.all([client.journalStatus(), client.journalCheckpoints({ limit: 20 })]).then(
      ([shown, listed]) => {
        if (stopped) return;
        setStatus(shown);
        setCheckpoints(listed.checkpoints);
      },
      (failed) => !stopped && setError(plainError(failed).message),
    );
    return () => {
      stopped = true;
    };
  }, [client]);
  const save = async (checkpoint: JournalCheckpoint, form: 'note' | 'file') => {
    setFailure(null);
    try {
      const name = `checkpoint-${checkpoint.treeSize.padStart(12, '0')}-${checkpoint.signedAt.replace(/[-:]/g, '').slice(0, 15)}Z`;
      if (form === 'note') saveBytes(text(checkpoint.note), `${name}.txt`, 'text/plain');
      // The file with its time-stamp tokens is read one at a time; the list leaves the tokens out.
      else
        saveBytes(text((await client.journalCheckpoint(checkpoint.id)).checkpoint), `${name}.json`, 'application/json');
    } catch (failed) {
      setFailure(plainError(failed).message);
    }
  };
  return (
    <section className="records-list" aria-label="Journal checkpoints" data-testid="journal-checkpoints">
      <h3>Journal checkpoints</h3>
      {error && (
        <Notice tone="alert" title="The checkpoints could not be read">
          {error}
        </Notice>
      )}
      {!status && !error && <Spinner label="Reading the journal checkpoints" />}
      {status && (
        <>
          <p className="records-note" data-testid="journal-checkpoints-statement">
            {inWords(status.statement, status.latest?.signedAt)}
          </p>
          {status.signing && (
            <>
              <p className="records-note">
                A checkpoint is a signed statement of how many entries your journal holds and their head. It binds this
                Ledger only once a copy is kept somewhere the Ledger server cannot write: save them there, weekly. What
                a checkpoint shows and what it does not is in the deployment guide, under Journal checkpoints.
              </p>
              <dl className="records-fields">
                <dt>Journal’s name in its checkpoints</dt>
                <dd>{status.origin ?? 'Not named yet: the workers have not looked at this journal'}</dd>
                <dt>Entries counted into the tree</dt>
                <dd>{status.entries}</dd>
                <dt>Public key (SHA-256)</dt>
                <dd>
                  <code>{status.publicKeySha256}</code>
                </dd>
              </dl>
            </>
          )}
          {status.problems.map((problem) => (
            <Notice key={`${problem.kind}-${problem.foundAt}`} tone="alert" title={`Found ${when(problem.foundAt)}`}>
              {problem.statement}
            </Notice>
          ))}
          {failure && (
            <Notice tone="alert" title="Nothing was saved">
              {failure}
            </Notice>
          )}
          {status.signing && checkpoints && checkpoints.length > 0 && (
            <div className="records-table-scroll">
              <table className="records-table" aria-label="Checkpoints">
                <thead>
                  <tr>
                    <th scope="col">Checkpoint</th>
                    <th scope="col">Posted to the webhook</th>
                    <th scope="col">Keep a copy</th>
                  </tr>
                </thead>
                <tbody>
                  {checkpoints.map((checkpoint) => (
                    <tr key={checkpoint.id} data-testid="journal-checkpoint">
                      <td>
                        <CheckpointWords checkpoint={checkpoint} />
                      </td>
                      <td>{checkpoint.webhook.statement}</td>
                      <td>
                        <Button type="button" onClick={() => void save(checkpoint, 'note')}>
                          Save as text
                        </Button>{' '}
                        <Button type="button" onClick={() => void save(checkpoint, 'file')}>
                          Save with its time-stamps
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
