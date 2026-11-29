import { describe, expect, it } from 'vitest';
import {
  REGISTER_FIELDS,
  answerCodeVersionsRequest,
  answerRegisterDocumentsRequest,
  inventedCodeVersions,
  inventedRegisterDocuments,
  recordedCodeVersions,
  recordedRegisterDocuments,
} from '../src/published-text.js';

// The stand-ins for the two publishers of regulation text: what they serve as recorded, and what the scene
// `changed` adds, every piece of which is invented and says so.

const fields = REGISTER_FIELDS.map((field) => `fields[]=${field}`).join('&');
const search = (conditions: string, more = '') =>
  new URLSearchParams(`${conditions}&order=oldest&per_page=100&${fields}${more}`);
const ORIGIN = 'http://127.0.0.1:4002';
const documents = (body: string) =>
  ((JSON.parse(body) as { results?: { document_number: string }[] }).results ?? []).map((item) => item.document_number);

describe('the recorded answers', () => {
  it('hold nothing dated after the edition the Part 107 pack quotes, and no document of the type Rule', () => {
    const versions = recordedCodeVersions().map((text) => JSON.parse(text) as Record<string, unknown>);
    expect(versions).toHaveLength(27);
    expect(versions.every((version) => String(version.amendment_date) < '2026-01-01')).toBe(true);
    expect(versions.every((version) => String(version.issue_date) < '2026-01-01')).toBe(true);
    const recorded = recordedRegisterDocuments().map((text) => JSON.parse(text) as Record<string, unknown>);
    expect(recorded.map((document) => document.type)).toEqual(Array(4).fill('Proposed Rule'));
    expect(recorded.every((document) => Object.keys(document).join() === REGISTER_FIELDS.join())).toBe(true);
  });

  it('are served byte for byte, each version and each document as the service sent it', () => {
    const code = answerCodeVersionsRequest(
      '/api/versioner/v1/versions/title-14.json',
      new URLSearchParams('part=107'),
      'recorded',
      'gzip',
    )!;
    for (const text of recordedCodeVersions()) expect(code.body).toContain(text);
    expect(JSON.parse(code.body).meta).toEqual({
      title: '14',
      part: '107',
      result_count: '27',
      latest_amendment_date: '2025-11-03',
      latest_issue_date: '2025-11-03',
    });
    const byNumber = answerRegisterDocumentsRequest(
      '/api/v1/documents.json',
      search('conditions[regulation_id_number]=2120-AL82'),
      'recorded',
      ORIGIN,
    )!;
    const byDocket = answerRegisterDocumentsRequest(
      '/api/v1/documents.json',
      search('conditions[docket_id]=FAA-2025-1908'),
      'recorded',
      ORIGIN,
    )!;
    for (const text of recordedRegisterDocuments()) {
      expect(byNumber.body).toContain(text);
      expect(byDocket.body).toContain(text);
    }
    expect(documents(byDocket.body)).toEqual(['2025-14992', '2025-18873', '2026-01644', '2026-02649']);
  });

  it('answer a search that finds nothing as the service does, with a count and no results', () => {
    const none = answerRegisterDocumentsRequest(
      '/api/v1/documents.json',
      search(
        'conditions[cfr][title]=14&conditions[cfr][part]=108&conditions[type][]=RULE&conditions[publication_date][gte]=2025-08-07',
      ),
      'recorded',
      ORIGIN,
    )!;
    expect(JSON.parse(none.body)).toEqual({ description: 'Documents affecting 14 CFR 108', count: 0 });
  });
});

describe('the invented scene', () => {
  it('marks every document it adds as invented, and numbers none like a published one', () => {
    for (const text of inventedRegisterDocuments) {
      const document = JSON.parse(text) as { title: string; document_number: string; html_url: string };
      expect(document.title).toMatch(/^Invented for a test: /);
      expect(document.document_number).toMatch(/^2027-9000\d$/);
      expect(document.html_url).toContain('/invented-for-a-test');
    }
    expect(Object.keys(inventedCodeVersions)).toEqual(['107', '108']);
  });

  it('serves a page at a time with the address of the next, and refuses a search it cannot answer as asked', () => {
    const first = answerRegisterDocumentsRequest(
      '/api/v1/documents.json',
      new URLSearchParams(`conditions[regulation_id_number]=2120-AL82&order=oldest&per_page=3&${fields}`),
      'changed',
      ORIGIN,
    )!;
    const head = JSON.parse(first.body) as { count: number; total_pages: number; next_page_url: string };
    expect(head).toMatchObject({ count: 7, total_pages: 3 });
    const next = new URL(head.next_page_url);
    expect(next.origin).toBe(ORIGIN);
    const second = answerRegisterDocumentsRequest(next.pathname, next.searchParams, 'changed', ORIGIN)!;
    expect(documents(second.body)).toEqual(['2026-02649', '2027-90001', '2027-90002']);
    expect(
      answerRegisterDocumentsRequest('/api/v1/documents.json', new URLSearchParams('order=oldest'), 'changed', ORIGIN)!
        .status,
    ).toBe(400);
    expect(
      answerRegisterDocumentsRequest('/api/v1/agencies', new URLSearchParams(), 'changed', ORIGIN),
    ).toBeUndefined();
  });

  it('answers 503 from both publishers when unavailable', () => {
    expect(
      answerCodeVersionsRequest(
        '/api/versioner/v1/versions/title-14.json',
        new URLSearchParams('part=107'),
        'unavailable',
        'gzip',
      )!.status,
    ).toBe(503);
    expect(
      answerRegisterDocumentsRequest(
        '/api/v1/documents.json',
        search('conditions[regulation_id_number]=2120-AL82'),
        'unavailable',
        ORIGIN,
      )!.status,
    ).toBe(503);
  });
});
