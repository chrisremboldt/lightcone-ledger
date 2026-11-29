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
  codeVersionParts,
  codeVersionsPath,
  publishedCodeAmendmentsAdapter,
  translatePublishedCodeAmendments,
} from '../src/published-code-amendments.js';
import { type PublicationsBinding, parsePublications } from '../src/published-text.js';
import { ServicePoll, readAttemptOf } from '../src/source-transports.js';
import {
  answerCodeVersionsRequest,
  inventedCodeVersions,
  recordedCodeVersions,
} from '../../../apps/emulators/src/published-text.js';
import { createEmulator, emulatorConfig } from '../../../apps/emulators/src/server.js';

const goldenDirectory = join(import.meta.dirname, '../src/golden/published-code-amendments');
const organizationId = 'organization:tenant-example-ridge';
const bound = (publications: string): TranslationContext<PublicationsBinding> => ({
  subjects: { scope: 'source' },
  binding: { ...parsePublications(publications), organizationId },
});
// The edition the Part 107 pack quotes, and the day the notice the Part 108 pack quotes was published.
const context = bound('14CFR107@2026-01-01;14CFR108@2025-08-07');
const message = (text: string): VendorMessage => ({
  bytes: new TextEncoder().encode(text),
  contentType: 'application/json',
  transport: { method: 'GET', path: '/api/versioner/v1/versions/title-14.json' },
  capturedAt: '2026-11-29T19:30:09.000Z',
});
const recorded = (identifier: string, amended: string) =>
  recordedCodeVersions().find((text) => {
    const version = JSON.parse(text) as { identifier: string; amendment_date: string };
    return version.identifier === identifier && version.amendment_date === amended;
  })!;
const invented = (part: string, identifier: string) =>
  inventedCodeVersions[part]!.find((text) => (JSON.parse(text) as { identifier: string }).identifier === identifier)!;

describe('published Code amendments adapter on the contract', () => {
  it('passes the conformance kit against its golden files, the versions among them fetched from the service', async () => {
    const report = await assertAdapterConformance({
      adapter: publishedCodeAmendmentsAdapter,
      context: bound('14CFR107@2025-01-01;14CFR108@2025-08-07'),
      goldenDirectory,
      vendorTerms: ['ecfr', 'govinfo'],
    });
    expect(report.checked).toMatchObject({ goldens: 8, observations: 5 });
  });

  it('records an amended section with the publisher’s dates and its own address for the text as of that day', () => {
    const { drafts, rejections } = translatePublishedCodeAmendments(message(invented('107', '107.51')), context);
    expect(rejections).toEqual([]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      type: 'published-text.amendment',
      subject: { kind: 'organization', id: organizationId, scope: 'ledger' },
      occurredAt: '2026-03-16T00:00:00Z',
      values: {
        codeTitle: '14',
        part: '107',
        unit: 'section',
        identifier: '107.51',
        heading: '§ 107.51 Operating limitations for small unmanned aircraft.',
        effectiveOn: '2026-03-16',
        issuedOn: '2026-03-16',
        removed: false,
        readAt: 'https://www.ecfr.gov/on/2026-03-16/title-14/section-107.51',
      },
    });
  });

  it('records a removed section as removed', () => {
    const { drafts } = translatePublishedCodeAmendments(message(invented('107', '107.36')), context);
    expect(drafts[0]!.values).toMatchObject({ identifier: '107.36', removed: true, effectiveOn: '2026-03-16' });
  });

  it('carries the heading of a section the publisher emptied without marking it removed', () => {
    const { drafts } = translatePublishedCodeAmendments(
      message(recorded('107.5', '2025-11-03')),
      bound('14CFR107@2025-01-01'),
    );
    expect(drafts[0]!.values).toMatchObject({ heading: '§ 107.5 [Reserved]', removed: false });
  });

  it('records nothing, and keeps nothing, for a section not amended after the configured day', async () => {
    const sink = new InMemoryObservationSink();
    for (const text of recordedCodeVersions()) {
      const outcome = await translateAndSubmit(publishedCodeAmendmentsAdapter, message(text), context, sink);
      expect(outcome.rejections).toEqual([]);
    }
    // The recorded answer holds no version dated or issued after 1 January 2026.
    expect(sink.observations).toEqual([]);
    expect(sink.originals.size).toBe(0);
  });

  it('does not record the same content issued again, whatever its issue date', () => {
    const reissue = invented('107', '107.65');
    expect(JSON.parse(reissue)).toMatchObject({ substantive: false, issue_date: '2026-04-02' });
    expect(translatePublishedCodeAmendments(message(reissue), context)).toMatchObject({ drafts: [], rejections: [] });
    // Four of the recorded versions are such; with a day before all of them, none is recorded.
    const early = bound('14CFR107@2017-01-01');
    const unchanged = recordedCodeVersions().filter(
      (text) => !(JSON.parse(text) as { substantive: boolean }).substantive,
    );
    expect(unchanged).toHaveLength(4);
    for (const text of unchanged) expect(translatePublishedCodeAmendments(message(text), early).drafts).toEqual([]);
  });

  it('records a change issued after the configured day though it is dated before it', () => {
    const late = invented('107', '107.51')
      .replace('"amendment_date":"2026-03-16"', '"amendment_date":"2025-12-15"')
      .replace('"issue_date":"2026-03-16"', '"issue_date":"2026-02-09"');
    const { drafts } = translatePublishedCodeAmendments(message(late), context);
    expect(drafts[0]!.values).toMatchObject({ effectiveOn: '2025-12-15', issuedOn: '2026-02-09' });
  });

  it('records nothing for a part the source does not follow', () => {
    expect(
      translatePublishedCodeAmendments(message(invented('107', '107.51')), bound('14CFR91@2020-01-01')),
    ).toMatchObject({ drafts: [], rejections: [] });
  });

  it('reads the settings, and cuts an answer into its versions or says it cannot be read', () => {
    expect(parsePublications('14CFR107@2026-01-01; RIN:2120-AL82;DOCKET:FAA-2025-1908')).toEqual({
      parts: [{ codeTitle: '14', part: '107', after: '2026-01-01' }],
      regulationIdNumbers: ['2120-AL82'],
      docketIds: ['FAA-2025-1908'],
    });
    for (const refused of [
      '',
      '14 CFR 107',
      '14CFR107',
      '14CFR107@2026-13-40',
      'RIN:AL82',
      '14CFR107@2026-01-01;14CFR107@2025-01-01',
    ])
      expect(() => parsePublications(refused), refused).toThrow();
    expect(codeVersionsPath({ codeTitle: '14', part: '107' })).toBe(
      '/api/versioner/v1/versions/title-14.json?part=107',
    );
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(codeVersionParts(encode('{"content_versions":[],"meta":{}}'))).toEqual([]);
    expect(() => codeVersionParts(encode('<html>Request access</html>'))).toThrow('not JSON');
    expect(() => codeVersionParts(encode('{"error":"busy"}'))).toThrow('holds no content_versions');
  });
});

describe('published Code amendments adapter against the emulator', () => {
  const { server, state } = createEmulator({ ...emulatorConfig({}), port: 0 });
  let base: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /** Reads the two parts until the condition holds, submitting each message as the process does, in order. */
  async function reading(
    sink: InMemoryObservationSink,
    enough: (received: VendorMessage[]) => boolean,
    during?: () => void,
  ) {
    const received: VendorMessage[] = [];
    const poll = new ServicePoll(
      {
        url: `${base}${codeVersionsPath(context.binding.parts[0]!)}`,
        moreUrls: [`${base}${codeVersionsPath(context.binding.parts[1]!)}`],
        headers: { 'user-agent': 'ledger-adapter-test' },
        intervalMs: 5,
        retry: { initialMs: 1, maxMs: 4 },
        split: codeVersionParts,
        readAttempts: { everyMs: 0 },
      },
      async (item) => {
        received.push(item);
      },
    );
    void poll.start();
    for (let attempt = 0; attempt < 1000 && !enough(received); attempt++) {
      during?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await poll.stop();
    for (const item of received) await translateAndSubmit(publishedCodeAmendmentsAdapter, item, context, sink);
    return received;
  }
  const reads = (sink: InMemoryObservationSink) =>
    sink.observations.filter((entry) => entry.observation.type === 'published-text.read');
  const amendments = (sink: InMemoryObservationSink) =>
    sink.observations
      .filter((entry) => entry.observation.type === 'published-text.amendment')
      .map((entry) => entry.observation.values as { identifier: string; effectiveOn: string; removed: boolean });

  it('records an answered read and no amendment while nothing is dated after the edition, Part 108 not being in the Code', async () => {
    state.publishedTextScene = 'recorded';
    const sink = new InMemoryObservationSink();
    await reading(sink, (received) => received.some((item) => readAttemptOf(item)));
    expect(amendments(sink)).toEqual([]);
    expect(reads(sink)[0]!.observation.values).toEqual({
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
    });
  });

  it('records each later version once however often it is read, and the read after what it read', async () => {
    state.publishedTextScene = 'changed';
    const sink = new InMemoryObservationSink();
    const received = await reading(sink, (items) => items.filter((item) => readAttemptOf(item)).length >= 3);
    expect(amendments(sink).sort((a, b) => a.identifier.localeCompare(b.identifier))).toEqual([
      // A section no rule quotes is recorded too: which rules quote what is not the adapter's to know.
      expect.objectContaining({ identifier: '107.3', removed: false }),
      expect.objectContaining({ identifier: '107.36', removed: true }),
      expect.objectContaining({ identifier: '107.51', effectiveOn: '2026-03-16', removed: false }),
      // Part 108 is in the Code in this scene: its sections are recorded like any other.
      expect.objectContaining({ identifier: '108.40', effectiveOn: '2027-07-13' }),
      expect.objectContaining({ identifier: '108.45' }),
      expect.objectContaining({ identifier: '108.999' }),
    ]);
    const firstRead = received.findIndex((item) => readAttemptOf(item));
    expect(
      received.slice(0, firstRead).some((item) => new TextDecoder().decode(item.bytes).includes('"108.999"')),
    ).toBe(true);
    // The same amendment read again, here inside a longer answer than it was first read in.
    state.publishedTextScene = 'recorded';
    const first = new InMemoryObservationSink();
    const amended = invented('107', '107.51');
    const once = await translateAndSubmit(publishedCodeAmendmentsAdapter, message(amended), context, first);
    const again = await translateAndSubmit(publishedCodeAmendmentsAdapter, message(amended), context, first);
    expect(again.submitted[0]!.receiptId).toBe(once.submitted[0]!.receiptId);
    expect(again.artifactId).toBe(once.artifactId);
    expect(first.observations).toHaveLength(1);
    expect(first.originals.size).toBe(1);
    expect(new TextDecoder().decode([...first.originals.values()][0]!.bytes)).toBe(amended);
  });

  it('records a failed read with the reason, and nothing else, when the service does not answer', async () => {
    state.publishedTextScene = 'unavailable';
    const sink = new InMemoryObservationSink();
    await reading(sink, (received) => received.some((item) => readAttemptOf(item)));
    expect(amendments(sink)).toEqual([]);
    expect(reads(sink)[0]!.observation.values).toMatchObject({ outcome: 'failed', reason: 'the service answered 503' });
    expect(reads(sink)[0]!.observation.limitations.at(-1)).toContain('it holds no bytes from the publisher');
    state.publishedTextScene = 'recorded';
  });

  it('answers as the service does to a request that does not allow a compressed response', () => {
    const query = new URLSearchParams('part=107');
    const path = '/api/versioner/v1/versions/title-14.json';
    expect(answerCodeVersionsRequest(path, query, 'recorded', undefined)?.status).toBe(406);
    expect(answerCodeVersionsRequest(path, query, 'recorded', 'gzip, deflate')?.status).toBe(200);
    expect(answerCodeVersionsRequest('/api/versioner/v1/titles.json', query, 'recorded', 'gzip')).toBeUndefined();
    expect(answerCodeVersionsRequest(path, new URLSearchParams('part=108'), 'recorded', 'gzip')?.body).toBe(
      '{"content_versions":[],"meta":{"title":"14","part":"108","result_count":"0"}}',
    );
  });
});
