import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../api/src/index.js';
import { createEmulator, emulatorConfig } from '../../emulators/src/server.js';
import type { AcceptedObservation, ObservationListResponse } from '../../../packages/contracts/src/index.js';
import { sha256 } from '../../../packages/integrity/src/index.js';
import { createPool, MemoryObjectStore, type AuthContext } from '../../../packages/persistence/src/index.js';
import { settleOwnedWork } from '../../../tests/integration/worker-queue.js';
import { runAdapterHost } from '../src/host.js';

// The two adapters that read publishers of regulation text, as an operator starts them, between the emulated
// publishers and the real API on the test database. What Ledger holds afterwards is read back through the API. The
// emulators serve answers recorded from the live services, and in the scene `changed` invented later ones.

interface Line {
  readonly event: string;
  readonly message: string;
  readonly received?: number;
  readonly submittedMessages?: number;
  readonly queued?: number;
}

describe.runIf(process.env.LEDGER_ENV !== 'staging')('The published text adapters against the real API', () => {
  const prefix = `published-text-host-${randomUUID()}`;
  const tenantId = `${prefix}:org`;
  const sourceId = `${prefix}-publishers`;
  const pool = createPool();
  const admin = createPool(process.env.DATABASE_ADMIN_URL);
  const emulator = createEmulator({ ...emulatorConfig({}), port: 0 });
  const who = {} as Record<'reader' | 'source', AuthContext>;
  const asked: string[] = [];
  let emulatorBase = '';
  let app: Awaited<ReturnType<typeof createApp>>;
  let address = '';
  const PUBLICATIONS = '14CFR107@2026-01-01;14CFR108@2025-08-07;RIN:2120-AL82;DOCKET:FAA-2025-1908';

  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (String(input).startsWith(emulatorBase)) asked.push(`${String(input).slice(emulatorBase.length)}`);
    return fetch(input, init);
  }) as typeof fetch;

  function call(principal: AuthContext, method: 'GET' | 'POST', url: string, payload?: unknown) {
    return app.inject({
      method,
      url,
      headers: { authorization: `Bearer ledger-dev-${principal.id}`, 'idempotency-key': randomUUID() },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  }

  /** What Ledger holds of one type about the organization, replaced ones included. */
  async function onFile(type: string): Promise<AcceptedObservation[]> {
    const query = new URLSearchParams({
      subjectKind: 'organization',
      subjectId: `organization:${tenantId}`,
      type,
      from: '1970-01-01T00:00:00.000Z',
      to: '9999-12-31T23:59:59.000Z',
      limit: '500',
      include: 'all',
    });
    const response = await call(who.reader, 'GET', `/v1/observations?${query}`);
    expect(response.statusCode, response.body).toBe(200);
    const list = response.json<ObservationListResponse>();
    expect(list.page.hasMore).toBe(false);
    return list.observations;
  }
  const valuesOf = async <Values>(type: string) =>
    (await onFile(type)).map((item) => (item.observation as { values: Values }).values);

  /** One adapter process, started as an operator starts it. */
  function start(adapter: string, more: string[] = []) {
    const stop = new AbortController();
    const lines: Line[] = [];
    const exit = runAdapterHost(
      [adapter, '--service-url', emulatorBase, '--publications', PUBLICATIONS, '--poll-seconds', '5', ...more],
      {
        LEDGER_API_URL: address,
        LEDGER_API_CREDENTIAL: `ledger-dev-${who.source.id}`,
        LEDGER_CREDENTIAL_LABEL: 'Fictional publisher reader on the office host',
      },
      { out: (line) => lines.push(JSON.parse(line) as Line), stop: stop.signal, fetcher, summaryMs: 100 },
    );
    return {
      lines,
      /**
       * Resolves once the process has been handed this many messages and submitted those that gave an observation,
       * with nothing waiting. A version that is not a later one gives nothing to submit.
       */
      async submitted(messages: number, withObservations = messages) {
        const deadline = Date.now() + 40_000;
        while (
          !lines.some(
            (line) =>
              line.event === 'summary' &&
              line.received === messages &&
              line.submittedMessages === withObservations &&
              line.queued === 0,
          )
        ) {
          if (Date.now() > deadline)
            throw new Error(`The process did not submit ${messages}: ${JSON.stringify(lines)}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      },
      async stop() {
        stop.abort();
        return exit;
      },
    };
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => emulator.server.listen(0, '127.0.0.1', resolve));
    emulatorBase = `http://127.0.0.1:${(emulator.server.address() as AddressInfo).port}`;
    app = await createApp({ pool, env: 'test', objectStore: new MemoryObjectStore() });
    address = await app.listen({ host: '127.0.0.1', port: 0 });
    await admin.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Example Ridge Survey']);
    const people = {
      reader: { kind: 'human', capabilities: ['evidence:read', 'flight:read', 'authority:write'] },
      // A source as the other adapters' credentials are issued: it may write and not read.
      source: { kind: 'source', capabilities: ['input:write'] },
    } as const;
    for (const [role, person] of Object.entries(people) as [keyof typeof people, (typeof people)['reader']][]) {
      who[role] = {
        id: `${tenantId}:${role}`,
        tenantId,
        name: `Fictional ${role}`,
        kind: person.kind,
        revision: 1,
        capabilities: [...person.capabilities],
      };
      await admin.query('INSERT INTO principals(id,tenant_id,name,kind,capabilities) VALUES($1,$2,$3,$4,$5)', [
        who[role].id,
        tenantId,
        who[role].name,
        person.kind,
        person.capabilities,
      ]);
      await admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [
        sha256(`ledger-dev-${who[role].id}`),
        who[role].id,
      ]);
    }
    const current = await call(who.reader, 'GET', `/v1/authority/principals/${encodeURIComponent(who.source.id)}`);
    const granted = await call(who.reader, 'POST', '/v1/commands', {
      kind: 'authority.update',
      principalId: who.source.id,
      expectedRevision: current.json().principal.revision,
      capabilities: current.json().principal.capabilities,
      observationGrants: ['amendment', 'document', 'read'].map((noun) => ({
        sourceId,
        observationType: `published-text.${noun}`,
      })),
    });
    expect(granted.statusCode, granted.body).toBe(201);
  });

  afterAll(async () => {
    await settleOwnedWork([prefix]);
    if (app) await app.close();
    emulator.server.closeAllConnections();
    await new Promise<void>((resolve) => emulator.server.close(() => resolve()));
    await pool.end();
    await admin.end();
  });

  it('reads each part of the Code, records a read and nothing else while nothing changed, then each later version once', async () => {
    emulator.state.publishedTextScene = 'recorded';
    const first = start('published-code-amendments');
    // Every recorded version is handed over and none is after the edition: only the read is submitted.
    await first.submitted(28, 1);
    expect(await first.stop()).toBe(0);
    expect(first.lines[0]!.message).toContain('Fidelity captured_source_replay');
    expect([...new Set(asked)]).toEqual([
      '/api/versioner/v1/versions/title-14.json?part=107',
      '/api/versioner/v1/versions/title-14.json?part=108',
    ]);
    expect(await onFile('published-text.amendment')).toEqual([]);
    expect(await valuesOf('published-text.read')).toEqual([
      {
        interface: 'code_versions',
        following: {
          parts: [
            { codeTitle: '14', part: '107', after: '2026-01-01' },
            { codeTitle: '14', part: '108', after: '2025-08-07' },
          ],
          regulationIdNumbers: [],
          docketIds: [],
        },
        outcome: 'answered',
      },
    ]);

    emulator.state.publishedTextScene = 'changed';
    const second = start('published-code-amendments');
    await second.submitted(35, 7);
    expect(await second.stop()).toBe(0);
    const amendments = await valuesOf<{ identifier: string; removed: boolean; effectiveOn: string }>(
      'published-text.amendment',
    );
    expect(
      amendments.map((item) => `${item.identifier} ${item.effectiveOn}${item.removed ? ' removed' : ''}`).sort(),
    ).toEqual([
      '107.3 2026-03-16',
      '107.36 2026-03-16 removed',
      '107.51 2026-03-16',
      '108.40 2027-07-13',
      '108.45 2027-07-13',
      '108.999 2027-07-13',
    ]);
    const [amendment] = (await onFile('published-text.amendment')).filter(
      (item) => (item.observation as { values: { identifier: string } }).values.identifier === '107.51',
    );
    expect(amendment).toMatchObject({
      sourceId,
      subject: { kind: 'organization', id: `organization:${tenantId}`, resolution: 'ledger' },
      fidelity: 'captured_source_replay',
    });

    // A process started again reads the same answer: the same versions, under the same keys, and nothing twice.
    const third = start('published-code-amendments');
    await third.submitted(35, 7);
    expect(await third.stop()).toBe(0);
    expect(await onFile('published-text.amendment')).toHaveLength(6);
    expect((await valuesOf<{ outcome: string }>('published-text.read')).map((item) => item.outcome)).toEqual([
      'answered',
      'answered',
      'answered',
    ]);
  });

  it('records a failed read when the publisher does not answer', async () => {
    emulator.state.publishedTextScene = 'unavailable';
    const failing = start('published-code-amendments');
    await failing.submitted(1);
    expect(await failing.stop()).toBe(0);
    expect(failing.lines.some((line) => line.event === 'poll_failed_retrying')).toBe(true);
    expect((await valuesOf<{ outcome: string; reason?: string }>('published-text.read')).at(-1)).toMatchObject({
      outcome: 'failed',
      reason: 'the service answered 503',
    });
    expect(await onFile('published-text.amendment')).toHaveLength(6);
  });

  it('reads the Federal Register by identifier number, by docket and by part, and records each document once', async () => {
    emulator.state.publishedTextScene = 'changed';
    asked.length = 0;
    const register = start('published-register-documents');
    // Eight documents, one found only by the search by part, and the read.
    await register.submitted(9);
    expect(await register.stop()).toBe(0);
    expect(asked.filter((url) => url.includes('regulation_id_number')).length).toBeGreaterThan(0);
    expect(asked.filter((url) => url.includes('docket_id')).length).toBeGreaterThan(0);
    expect(asked.filter((url) => url.includes('conditions[cfr][part]=108')).length).toBeGreaterThan(0);
    const documents = await valuesOf<{ documentNumber: string; documentType: string; action?: string }>(
      'published-text.document',
    );
    expect(documents.map((item) => `${item.documentNumber} ${item.documentType}`).sort()).toEqual([
      '2025-14992 proposed_rule',
      '2025-18873 proposed_rule',
      '2026-01644 proposed_rule',
      '2026-02649 proposed_rule',
      '2027-90001 proposed_rule',
      '2027-90002 proposed_rule',
      '2027-90003 rule',
      '2027-90004 rule',
    ]);
    expect(documents.find((item) => item.documentNumber === '2027-90003')!.action).toBe('Final rule.');
    expect((await valuesOf<{ interface: string; outcome: string }>('published-text.read')).at(-1)).toMatchObject({
      interface: 'register_documents',
      outcome: 'answered',
    });
  });

  it('refuses settings that give it nothing to read', async () => {
    const errors: string[] = [];
    const exit = await runAdapterHost(
      ['published-code-amendments', '--service-url', emulatorBase, '--publications', 'RIN:2120-AL82'],
      {
        LEDGER_API_URL: address,
        LEDGER_API_CREDENTIAL: `ledger-dev-${who.source.id}`,
        LEDGER_CREDENTIAL_LABEL: 'Fictional publisher reader on the office host',
      },
      { out: () => undefined, err: (line) => errors.push(line) },
    );
    expect(exit).toBe(2);
    expect(errors[0]).toContain('--publications names no part of the Code');
  });
});
