import { readFileSync } from 'node:fs';

/**
 * Stand-ins for the two public interfaces that say what was published after a regulation text a rule pack quotes
 * (docs/design/published-text-changes.md).
 *
 * Recorded: fetched on 2026-11-29 at 19:30 UTC with plain GET requests, no account and no key.
 * - The Code of Federal Regulations (ecfr.gov), GET /api/versioner/v1/versions/title-14.json?part=107: 27 of its 176
 *   version objects, each exactly as sent, one per line; and ?part=108, which held none.
 * - The Federal Register (federalregister.gov), GET /api/v1/documents.json for the regulation identifier number
 *   2120-AL82, for the docket FAA-2025-1908 and for Rule documents citing 14 CFR Part 108, asking for the fields
 *   REGISTER_FIELDS: the four documents the first two returned (the same bytes in both), each exactly as sent.
 * Published government regulation data, kept as reference data.
 *
 * Invented: the recorded answers hold no change after the edition the Part 107 pack quotes and no document of the
 * type Rule in the rulemaking. The scene `changed` adds entries in the recorded shape that nobody published, each
 * marked invented below and in the recordings' README files. The scene `unavailable` answers 503.
 */
export const RECORDED_CODE_VERSIONS_FILE = new URL(
  '../recordings/published-code-2026-11-29/title-14-part-107.jsonl',
  import.meta.url,
);
export const RECORDED_REGISTER_DOCUMENTS_FILE = new URL(
  '../recordings/published-register-2026-11-29/documents.jsonl',
  import.meta.url,
);

export const publishedTextScenes = ['recorded', 'changed', 'unavailable'] as const;
export type PublishedTextScene = (typeof publishedTextScenes)[number];

const lines = (file: URL) => readFileSync(file, 'utf8').split('\n').filter(Boolean);
/** The recorded versions of sections of 14 CFR Part 107, each the exact text of one version object. */
export const recordedCodeVersions = (): string[] => lines(RECORDED_CODE_VERSIONS_FILE);
/** The recorded documents of the rulemaking, each the exact text of one result object. */
export const recordedRegisterDocuments = (): string[] => lines(RECORDED_REGISTER_DOCUMENTS_FILE);

const version = (
  part: string,
  identifier: string,
  name: string,
  amended: string,
  issued: string,
  marks: { substantive?: boolean; removed?: boolean; subpart?: string } = {},
) =>
  JSON.stringify({
    date: amended,
    amendment_date: amended,
    issue_date: issued,
    identifier,
    name,
    part,
    substantive: marks.substantive ?? true,
    removed: marks.removed ?? false,
    subpart: marks.subpart ?? 'B',
    title: '14',
    type: 'section',
  });

/**
 * INVENTED versions, in the recorded shape. Nobody published them: a section amended and a section removed after the
 * 2026 edition, the same content issued again, and sections of a part the Code does not hold.
 */
export const inventedCodeVersions: Readonly<Record<string, readonly string[]>> = {
  '107': [
    version(
      '107',
      '107.51',
      '§ 107.51   Operating limitations for small unmanned aircraft.',
      '2026-03-16',
      '2026-03-16',
    ),
    version('107', '107.36', '§ 107.36   Carriage of hazardous material.', '2026-03-16', '2026-03-16', {
      removed: true,
    }),
    version('107', '107.3', '§ 107.3   Definitions.', '2026-03-16', '2026-03-16', { subpart: 'A' }),
    version('107', '107.65', '§ 107.65   Aeronautical knowledge recency.', '2021-04-06', '2026-04-02', {
      substantive: false,
      subpart: 'C',
    }),
  ],
  '108': [
    version('108', '108.40', '§ 108.40   Operator recordkeeping requirements.', '2027-07-13', '2027-07-13', {
      subpart: 'A',
    }),
    version('108', '108.45', '§ 108.45   Operator reporting requirements.', '2027-07-13', '2027-07-13', {
      subpart: 'A',
    }),
    version('108', '108.999', '§ 108.999   An invented section no rule quotes.', '2027-07-13', '2027-07-13', {
      subpart: 'Z',
    }),
  ],
};

export const REGISTER_FIELDS = [
  'document_number',
  'type',
  'action',
  'title',
  'publication_date',
  'effective_on',
  'docket_ids',
  'regulation_id_numbers',
  'cfr_references',
  'html_url',
  'correction_of',
] as const;

const cited = (...parts: string[]) => parts.map((part) => ({ chapter: null, citation_url: null, part, title: 14 }));
const document = (
  number: string,
  type: string,
  action: string | null,
  title: string,
  published: string,
  more: { effective?: string; rulemaking?: boolean; correctionOf?: string; parts?: string[] } = {},
) =>
  JSON.stringify({
    document_number: number,
    type,
    action,
    title: `Invented for a test: ${title}`,
    publication_date: published,
    effective_on: more.effective ?? null,
    docket_ids: more.rulemaking === false ? ['Docket No. FAA-2027-0000'] : ['Docket No. FAA-2025-1908'],
    regulation_id_numbers: more.rulemaking === false ? [] : ['2120-AL82'],
    cfr_references: cited(...(more.parts ?? ['107', '108'])),
    html_url: `https://www.federalregister.gov/documents/${published.replaceAll('-', '/')}/${number}/invented-for-a-test`,
    correction_of: more.correctionOf ?? null,
  });

/**
 * INVENTED documents, in the recorded shape. Nobody published them: a reopening of the comment period and a
 * correction (both of the type Proposed Rule), a document of the type Rule under the rulemaking's identifier number,
 * and a document of the type Rule that only cites the proposed part and is a notification.
 */
export const inventedRegisterDocuments: readonly string[] = [
  document(
    '2027-90001',
    'Proposed Rule',
    'Notice of proposed rulemaking; reopening of comment period.',
    'Reopening of Comment Period',
    '2027-01-20',
  ),
  document(
    '2027-90002',
    'Proposed Rule',
    'Notice of proposed rulemaking (NPRM); correction.',
    'Correction',
    '2027-02-03',
    {
      correctionOf: '2025-14992',
    },
  ),
  document('2027-90003', 'Rule', 'Final rule.', 'A Rule Document Under the Rulemaking', '2027-05-14', {
    effective: '2027-07-13',
  }),
  document('2027-90004', 'Rule', 'Notification of availability.', 'A Notification Citing the Part', '2027-06-01', {
    rulemaking: false,
    parts: ['108'],
  }),
];

export interface PublishedTextAnswer {
  readonly status: 200 | 400 | 404 | 406 | 503;
  readonly body: string;
}
const json = (value: unknown) => JSON.stringify(value);
const unavailable: PublishedTextAnswer = { status: 503, body: json({ error: 'The service is unavailable' }) };

/**
 * Answers GET /api/versioner/v1/versions/title-14.json?part=… as the service does: every version it holds of the
 * part and a summary, or an empty list for a part it does not hold. Like the service, it answers 406 to a request
 * that does not allow a compressed response. Undefined for any other path.
 */
export function answerCodeVersionsRequest(
  path: string,
  query: URLSearchParams,
  scene: PublishedTextScene,
  acceptEncoding: string | undefined,
): PublishedTextAnswer | undefined {
  const title = /^\/api\/versioner\/v1\/versions\/title-(\d{1,2})\.json$/.exec(path)?.[1];
  if (!title) return undefined;
  if (scene === 'unavailable') return unavailable;
  if (!/\b(gzip|br|deflate)\b/.test(acceptEncoding ?? ''))
    return {
      status: 406,
      body: '<error><message>This endpoint requires response compression. Send an Accept-Encoding header that permits compression.</message></error>',
    };
  const part = query.get('part');
  if (!part || [...query.keys()].some((key) => key !== 'part'))
    return { status: 400, body: json({ error: 'This emulator answers ?part= only' }) };
  const held = [
    ...(title === '14' && part === '107' ? recordedCodeVersions() : []),
    ...(title === '14' && scene === 'changed' ? (inventedCodeVersions[part] ?? []) : []),
  ];
  const dates = (key: 'amendment_date' | 'issue_date') =>
    held
      .map((text) => (JSON.parse(text) as Record<string, string>)[key]!)
      .sort()
      .at(-1);
  const meta = {
    title,
    part,
    result_count: String(held.length),
    ...(held.length ? { latest_amendment_date: dates('amendment_date'), latest_issue_date: dates('issue_date') } : {}),
  };
  return { status: 200, body: `{"content_versions":[${held.join(',')}],"meta":${json(meta)}}` };
}

interface Listed {
  text: string;
  document: {
    document_number: string;
    type: string;
    publication_date: string;
    docket_ids: string[];
    regulation_id_numbers: string[];
    cfr_references: { part: string; title: number }[];
  };
}

/**
 * Answers GET /api/v1/documents.json as the service does for the three searches the adapter makes: by regulation
 * identifier number, by docket and by part cited (with type RULE and a first publication date), oldest first, a page
 * at a time, each result holding exactly the fields asked for. A search that finds nothing answers with a count of 0
 * and no results, as the service does. Undefined for any other path.
 */
export function answerRegisterDocumentsRequest(
  path: string,
  query: URLSearchParams,
  scene: PublishedTextScene,
  origin: string,
): PublishedTextAnswer | undefined {
  if (path !== '/api/v1/documents.json' && path !== '/api/v1/documents') return undefined;
  if (scene === 'unavailable') return unavailable;
  const refuse = (error: string): PublishedTextAnswer => ({ status: 400, body: json({ errors: [error] }) });
  const fields = query.getAll('fields[]');
  if (fields.length !== REGISTER_FIELDS.length || REGISTER_FIELDS.some((field) => !fields.includes(field)))
    return refuse(`This emulator answers only when asked for exactly the fields ${REGISTER_FIELDS.join(', ')}`);
  if (query.get('order') !== 'oldest') return refuse('This emulator answers order=oldest only');
  const perPage = Number(query.get('per_page') ?? 20);
  const page = Number(query.get('page') ?? 1);
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 1000 || !Number.isSafeInteger(page) || page < 1)
    return refuse('per_page and page must be whole numbers');
  const number = query.get('conditions[regulation_id_number]');
  const docket = query.get('conditions[docket_id]');
  const [title, part] = [query.get('conditions[cfr][title]'), query.get('conditions[cfr][part]')];
  const types = query.getAll('conditions[type][]');
  const since = query.get('conditions[publication_date][gte]');
  if ([number, docket, title && part].filter(Boolean).length !== 1)
    return refuse('Search by one of regulation_id_number, docket_id, or cfr title and part');
  const pool: Listed[] = [
    ...recordedRegisterDocuments(),
    ...(scene === 'changed' ? inventedRegisterDocuments : []),
  ].map((text) => ({ text, document: JSON.parse(text) as Listed['document'] }));
  const found = pool
    .filter(({ document: held }) =>
      number
        ? held.regulation_id_numbers.includes(number)
        : docket
          ? held.docket_ids.some((id) => id.includes(docket))
          : held.cfr_references.some((reference) => String(reference.title) === title && reference.part === part),
    )
    .filter(({ document: held }) => !types.length || types.includes(held.type === 'Rule' ? 'RULE' : held.type))
    .filter(({ document: held }) => !since || held.publication_date >= since)
    .sort(
      (a, b) =>
        a.document.publication_date.localeCompare(b.document.publication_date) ||
        a.document.document_number.localeCompare(b.document.document_number),
    );
  const description = number
    ? `Documents associated with RIN ${number}`
    : docket
      ? `Documents filed under agency docket ${docket}`
      : `Documents affecting ${title} CFR ${part}`;
  if (!found.length) return { status: 200, body: json({ description, count: 0 }) };
  const pages = Math.ceil(found.length / perPage);
  const shown = found.slice((page - 1) * perPage, page * perPage);
  const next = new URLSearchParams(query);
  next.set('page', String(page + 1));
  const head = {
    description,
    count: found.length,
    total_pages: pages,
    ...(page < pages ? { next_page_url: `${origin}/api/v1/documents?${next.toString()}` } : {}),
  };
  return { status: 200, body: `${json(head).slice(0, -1)},"results":[${shown.map(({ text }) => text).join(',')}]}` };
}
