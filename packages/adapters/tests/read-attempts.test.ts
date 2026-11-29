import { describe, expect, it } from 'vitest';
import type { VendorMessage } from '../src/adapter-contract.js';
import { READ_ATTEMPT_CONTENT_TYPE, ServicePoll, jsonArrayElements, readAttemptOf } from '../src/source-transports.js';

// What the shared poll gained for a source whose silence must not pass for "no change"
// (docs/design/published-text-changes.md): several URLs in one poll, and a record of each read.

const fast = { initialMs: 1, maxMs: 4 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('The condition did not come true in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('a poll that records its reads', () => {
  it('reads several URLs in one poll, and hands over nothing when one of them cannot be read', async () => {
    let secondAnswers = false;
    const received: VendorMessage[] = [];
    const poll = new ServicePoll(
      {
        url: 'https://service.example.invalid/list?part=1',
        moreUrls: ['https://service.example.invalid/list?part=2'],
        headers: {},
        intervalMs: 5,
        retry: fast,
        split: jsonArrayElements,
        fetcher: (async (url: string) =>
          url.endsWith('part=1')
            ? json(200, [{ id: 'A' }])
            : secondAnswers
              ? json(200, [{ id: 'B' }])
              : json(503, {})) as typeof fetch,
      },
      async (message) => {
        received.push(message);
      },
    );
    const running = poll.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(received).toEqual([]);
    secondAnswers = true;
    await until(() => received.length === 2);
    await poll.stop();
    await running;
    expect(received.map((item) => new TextDecoder().decode(item.bytes))).toEqual(['{"id":"A"}', '{"id":"B"}']);
  });

  it('records each read when asked to: answered after what it read, failed with the reason, once while it stays so', async () => {
    const answers: (() => Response)[] = [
      () => json(200, [{ id: 'A' }]),
      () => json(200, [{ id: 'A' }]),
      () => json(503, {}),
      () => json(503, {}),
      () => json(200, [{ id: 'A' }, { id: 'B' }]),
    ];
    const received: VendorMessage[] = [];
    const poll = new ServicePoll(
      {
        url: 'https://service.example.invalid/list',
        headers: {},
        intervalMs: 5,
        retry: fast,
        split: jsonArrayElements,
        readAttempts: { everyMs: 60_000 },
        fetcher: (async () => (answers.shift() ?? (() => json(200, [{ id: 'A' }, { id: 'B' }])))()) as typeof fetch,
      },
      async (message) => {
        received.push(message);
      },
    );
    const running = poll.start();
    await until(() => received.length === 5);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await poll.stop();
    await running;
    const told = received.map((item) => {
      const attempt = readAttemptOf(item);
      return attempt
        ? `${attempt.outcome}${attempt.reason ? `: ${attempt.reason}` : ''}`
        : new TextDecoder().decode(item.bytes);
    });
    // The second answered read and the second failed one fall inside the bound and are not recorded again.
    expect(told).toEqual(['{"id":"A"}', 'answered', 'failed: the service answered 503', '{"id":"B"}', 'answered']);
    expect(received[1]).toMatchObject({ contentType: READ_ATTEMPT_CONTENT_TYPE, transport: { path: 'read-attempt' } });
    expect(Date.parse(readAttemptOf(received[1]!)!.at)).not.toBeNaN();
    // A message of the source's own is never taken for a read.
    expect(readAttemptOf(received[0]!)).toBeUndefined();
  });

  it('records no read for a source that did not ask for it', async () => {
    const received: VendorMessage[] = [];
    const answers = [() => json(503, {}), () => json(200, [{ id: 'A' }])];
    const poll = new ServicePoll(
      {
        url: 'https://service.example.invalid/list',
        headers: {},
        intervalMs: 5,
        retry: fast,
        split: jsonArrayElements,
        fetcher: (async () => (answers.shift() ?? (() => json(200, [{ id: 'A' }])))()) as typeof fetch,
      },
      async (message) => {
        received.push(message);
      },
    );
    const running = poll.start();
    await until(() => poll.polls >= 3);
    await poll.stop();
    await running;
    expect(received.map((item) => item.contentType)).toEqual(['application/json']);
  });
});
