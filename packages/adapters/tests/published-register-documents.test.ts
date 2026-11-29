import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type TranslationContext,
  type VendorMessage,
  InMemoryObservationSink,
  translateAndSubmit,
} from '../src/adapter-contract.js';
import { assertAdapterConformance } from '../src/conformance.js';
import {
  REGISTER_DOCUMENT_FIELDS,
  publishedRegisterDocumentsAdapter,
  registerDocumentParts,
  registerNextPage,
  registerSearchPaths,
  translatePublishedRegisterDocuments,
} from '../src/published-register-documents.js';
import { type PublicationsBinding, parsePublications } from '../src/published-text.js';
import { ServicePoll, readAttemptOf } from '../src/source-transports.js';
import {
  REGISTER_FIELDS,
  inventedRegisterDocuments,
  recordedRegisterDocuments,
} from '../../../apps/emulators/src/published-text.js';
import { createEmulator, emulatorConfig } from '../../../apps/emulators/src/server.js';

const goldenDirectory = join(import.meta.dirname, '../src/golden/published-register-documents');
const organizationId = 'organization:tenant-example-ridge';
const context: TranslationContext<PublicationsBinding> = {
  subjects: { scope: 'source' },
  binding: { ...parsePublications('RIN:2120-AL82;DOCKET:FAA-2025-1908;14CFR108@2025-08-07'), organizationId },
};
const message = (text: string): VendorMessage => ({
  bytes: new TextEncoder().encode(text),
  contentType: 'application/json',
  transport: { method: 'GET', path: '/api/v1/documents.json' },
  capturedAt: '2026-11-29T19:30:09.000Z',
});
const invented = (number: string) =>
  inventedRegisterDocuments.find(
    (text) => (JSON.parse(text) as { document_number: string }).document_number === number,
  )!;
const values = (text: string) => {
  const { drafts, rejections } = translatePublishedRegisterDocuments(message(text), context);
  expect(rejections).toEqual([]);
  return drafts[0]!.values as Record<string, unknown>;
};

describe('published Federal Register documents adapter on the contract', () => {
  it('passes the conformance kit against its golden files, the documents among them fetched from the service', async () => {
    const report = await assertAdapterConformance({
      adapter: publishedRegisterDocumentsAdapter,
      context,
      goldenDirectory,
      vendorTerms: ['federalregister', 'govinfo'],
    });
    expect(report.checked).toMatchObject({ goldens: 6, observations: 3 });
  });

  it('asks for exactly the fields it reads, the ones the emulator serves', () => {
    expect([...REGISTER_DOCUMENT_FIELDS]).toEqual([...REGISTER_FIELDS]);
    expect(registerSearchPaths(context.binding)).toEqual([
      expect.stringContaining(
        'conditions[regulation_id_number]=2120-AL82&order=oldest&per_page=100&fields[]=document_number',
      ),
      expect.stringContaining('conditions[docket_id]=FAA-2025-1908&order=oldest'),
      expect.stringContaining(
        'conditions[cfr][title]=14&conditions[cfr][part]=108&conditions[type][]=RULE&conditions[publication_date][gte]=2025-08-07',
      ),
    ]);
  });

  it('records the four recorded documents each as the publisher types it, a reopening as a proposed rule', () => {
    const recorded = recordedRegisterDocuments().map(values);
    expect(recorded.map((document) => document.documentType)).toEqual(Array(4).fill('proposed_rule'));
    expect(recorded.map((document) => document.sourceType)).toEqual(Array(4).fill('Proposed Rule'));
    expect(recorded.map((document) => document.action)).toEqual([
      'Notice of proposed rulemaking (NPRM)',
      'Notice of proposed rulemaking (NPRM); Denial of extension of comment period.',
      'Notice of proposed rulemaking; reopening of comment period.',
      'Notice of proposed rulemaking (NPRM); Reopening of comment period; Denial of extension.',
    ]);
    // One prints its docket with the agency twice: kept as published, and still found to be of the docket.
    expect(recorded[2]).toMatchObject({
      docketIds: ['Docket No. FAA-FAA-2025-1908', 'Notice No. 25-07B'],
      follows: ['RIN:2120-AL82', 'DOCKET:FAA-2025-1908'],
    });
  });

  it('never reads the type from the action line: a reopening and a correction stay proposed rules', () => {
    expect(values(invented('2027-90001'))).toMatchObject({
      documentType: 'proposed_rule',
      action: 'Notice of proposed rulemaking; reopening of comment period.',
    });
    expect(values(invented('2027-90002'))).toMatchObject({ documentType: 'proposed_rule', correctionOf: '2025-14992' });
    // An action line that says "Final rule" on a document the publisher types Proposed Rule changes nothing.
    const mislabelled = invented('2027-90001').replace(
      'Notice of proposed rulemaking; reopening of comment period.',
      'Final rule; reopening of comment period.',
    );
    expect(values(mislabelled)).toMatchObject({ documentType: 'proposed_rule', sourceType: 'Proposed Rule' });
  });

  it('records a document of the type Rule as that type with its action line verbatim, whatever the line says', () => {
    expect(values(invented('2027-90003'))).toMatchObject({
      documentType: 'rule',
      sourceType: 'Rule',
      action: 'Final rule.',
      publishedOn: '2027-05-14',
      effectiveOn: '2027-07-13',
      follows: ['RIN:2120-AL82', 'DOCKET:FAA-2025-1908', '14CFR108'],
    });
    // A notification is of the type Rule too. It carries no identifier of the rulemaking and only cites the part.
    expect(values(invented('2027-90004'))).toMatchObject({
      documentType: 'rule',
      action: 'Notification of availability.',
      follows: ['14CFR108'],
    });
  });

  it('records a type it does not know as other, with the type as published', () => {
    const unknown = invented('2027-90001').replace('"type":"Proposed Rule"', '"type":"Uncategorized Document"');
    expect(values(unknown)).toMatchObject({ documentType: 'other', sourceType: 'Uncategorized Document' });
  });

  it('reports as not read a document that carries nothing the source follows', () => {
    const { drafts, rejections } = translatePublishedRegisterDocuments(message(invented('2027-90004')), {
      ...context,
      binding: { ...context.binding, parts: [] },
    });
    expect(drafts).toEqual([]);
    expect(rejections[0]!.reason).toContain('carries no followed regulation identifier number or docket');
  });

  it('cuts an answer into its documents, none for a search that found none, and says when it cannot be read', () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(registerDocumentParts(encode('{"description":"Documents","count":0}'))).toEqual([]);
    expect(() => registerDocumentParts(encode('{"description":"Documents","count":3}'))).toThrow('holds no results');
    expect(() => registerDocumentParts(encode('<html>Request access</html>'))).toThrow('not JSON');
    expect(
      registerNextPage(encode('{"count":4,"next_page_url":"https://example.invalid/api/v1/documents?page=2"}')),
    ).toBe('https://example.invalid/api/v1/documents?page=2');
    expect(registerNextPage(encode('{"count":4}'))).toBeUndefined();
  });
});

describe('published Federal Register documents adapter against the emulator', () => {
  const { server, state } = createEmulator({ ...emulatorConfig({}), port: 0 });
  let base: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function reading(perPage = 100) {
    const [first, ...more] = registerSearchPaths(context.binding).map(
      (path) => `${base}${path.replace('per_page=100', `per_page=${perPage}`)}`,
    );
    const received: VendorMessage[] = [];
    const poll = new ServicePoll(
      {
        url: first!,
        moreUrls: more,
        headers: { 'user-agent': 'ledger-adapter-test' },
        intervalMs: 5,
        retry: { initialMs: 1, maxMs: 4 },
        split: registerDocumentParts,
        nextPage: registerNextPage,
        readAttempts: { everyMs: 60_000 },
      },
      async (item) => {
        received.push(item);
      },
    );
    void poll.start();
    for (let attempt = 0; attempt < 1000 && !received.some((item) => readAttemptOf(item)); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await poll.stop();
    const sink = new InMemoryObservationSink();
    for (const item of received) await translateAndSubmit(publishedRegisterDocumentsAdapter, item, context, sink);
    const documents = sink.observations
      .filter((entry) => entry.observation.type === 'published-text.document')
      .map((entry) => entry.observation.values as { documentNumber: string; documentType: string });
    const read = sink.observations.find((entry) => entry.observation.type === 'published-text.read');
    return { received, sink, documents, read };
  }

  it('records a document found by two searches once, and the read after the documents', async () => {
    state.publishedTextScene = 'recorded';
    const { received, documents, read, sink } = await reading();
    expect(documents.map((document) => document.documentNumber)).toEqual([
      '2025-14992',
      '2025-18873',
      '2026-01644',
      '2026-02649',
    ]);
    expect(sink.originals.size).toBe(5);
    expect(readAttemptOf(received.at(-1)!)).toMatchObject({ outcome: 'answered' });
    expect(read!.observation.values).toMatchObject({
      interface: 'register_documents',
      outcome: 'answered',
      following: {
        regulationIdNumbers: ['2120-AL82'],
        docketIds: ['FAA-2025-1908'],
        parts: [{ codeTitle: '14', part: '108', after: '2025-08-07' }],
      },
    });
  });

  it('reads every page of a search, and finds a Rule document by each of the three searches', async () => {
    state.publishedTextScene = 'changed';
    const { documents } = await reading(2);
    expect(documents.map((document) => `${document.documentNumber} ${document.documentType}`)).toEqual([
      '2025-14992 proposed_rule',
      '2025-18873 proposed_rule',
      '2026-01644 proposed_rule',
      '2026-02649 proposed_rule',
      '2027-90001 proposed_rule',
      '2027-90002 proposed_rule',
      '2027-90003 rule',
      // Found only by the search for Rule documents citing the proposed part.
      '2027-90004 rule',
    ]);
    state.publishedTextScene = 'recorded';
  });

  it('records a failed read and no document when the service does not answer', async () => {
    state.publishedTextScene = 'unavailable';
    const { documents, read } = await reading();
    expect(documents).toEqual([]);
    expect(read!.observation.values).toMatchObject({ outcome: 'failed', reason: 'the service answered 503' });
    state.publishedTextScene = 'recorded';
  });
});
