import type { PublishedDocumentType } from '@ledger/contracts';
import { sha256 } from '@ledger/integrity';
import {
  type AdapterDescriptor,
  type ObservationAdapter,
  type TranslateFunction,
  type TranslationResult,
  decodeStrictJson,
  rejected,
  unknownKeys,
} from './adapter-contract.js';
import {
  type PublicationsBinding,
  PublishedTextRefusal,
  answerElements,
  dayStart,
  isCalendarDay,
  isRecord,
  organizationSubject,
  translateReadAttempt,
} from './published-text.js';

/**
 * Documents the Federal Register lists for a followed rulemaking, by its regulation identifier number and by its
 * docket, and documents of its type Rule that cite a followed part, one document per message. Each is recorded about
 * the organization with the publisher's own type and action line. And each read of the interface, answered or failed.
 */
export const publishedRegisterDocumentsDescriptor: AdapterDescriptor = {
  id: 'published-register-documents',
  version: '1.0.0',
  source: {
    vendor: 'Office of the Federal Register',
    product: 'FederalRegister.gov, documents interface',
    interface:
      'HTTPS GET /api/v1/documents.json, searched by regulation identifier number, by docket and by part cited, asking for exactly the fields read; one document of a result per message',
  },
  produces: [
    { type: 'published-text.document', version: 1 },
    { type: 'published-text.read', version: 1 },
  ],
  fidelity: 'captured_source_replay',
  limitations: [
    'Built against answers fetched from the live public service on 2026-11-29 and run against it for no length of time: it is not checked against a long-running poll, the service’s request limits or an outage.',
    'The document’s type is the publisher’s own, matched exactly. The publisher gives the type Rule to final rules and also to notifications that amend nothing, so a document of type rule is not shown to be a final rule. Its action line is carried as published for a person to read and is never matched on.',
    'A document is recorded when it itself carries a followed regulation identifier number, a followed docket within one of its docket ids, or is of type Rule and cites a followed part on or after that part’s configured day. A document a search returns that carries none of these is reported as not read.',
    'Docket ids are the publisher’s free text and are carried as published, misprints included.',
    'No documents published on the day of a read after it, and none the publisher’s search does not return, are on file. The search results were not compared with the printed Federal Register.',
    'A document on file says nothing about any pack that quotes the proposal. What it changes is a person’s reading.',
  ],
  documentation: [
    {
      reference:
        'The documents interface of federalregister.gov (/api/v1), its published description at federalregister.gov/developers/documentation/api/v1, and answers fetched 2026-11-29. Recorded under apps/emulators/recordings/published-register-2026-11-29.',
    },
  ],
};

/** The fields each search asks for: exactly those read, so a result's bytes change only when one of them does. */
export const REGISTER_DOCUMENT_FIELDS = [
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

const MESSAGE_MAX_BYTES = 256 * 1024;
const documentTypes: Readonly<Record<string, PublishedDocumentType>> = {
  Rule: 'rule',
  'Proposed Rule': 'proposed_rule',
  Notice: 'notice',
  'Presidential Document': 'presidential_document',
};
/** Identifiers compared without regard to case or to which dash the printer used. */
const compared = (value: string) => value.replace(/[‐-―−]/g, '-').toUpperCase();
const strings = (value: unknown, what: string, max: number): string[] => {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    throw new PublishedTextRefusal(`${what} must be a list of text`);
  return (value as string[]).filter((item) => item.trim()).map((item) => item.slice(0, max));
};

function citedParts(value: unknown): { codeTitle: string; part: string }[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new PublishedTextRefusal('cfr_references must be a list');
  const parts = new Map<string, { codeTitle: string; part: string }>();
  for (const reference of value) {
    if (!isRecord(reference)) throw new PublishedTextRefusal('cfr_references must hold objects');
    const codeTitle = String(reference.title);
    const part = String(reference.part);
    if (/^[1-9]\d?$/.test(codeTitle) && /^[0-9][0-9A-Za-z]{0,9}$/.test(part))
      parts.set(`${codeTitle}/${part}`, { codeTitle, part });
  }
  return [...parts.values()].slice(0, 200);
}

function translate(
  message: Parameters<TranslateFunction<PublicationsBinding>>[0],
  context: Parameters<TranslateFunction<PublicationsBinding>>[1],
): TranslationResult {
  const { binding } = context;
  const read = translateReadAttempt(message, binding, 'register_documents', {
    parts: binding.parts.map((part) => ({ ...part })),
    regulationIdNumbers: [...binding.regulationIdNumbers],
    docketIds: [...binding.docketIds],
  });
  if (read) return read;
  const decoded = decodeStrictJson(message.bytes, MESSAGE_MAX_BYTES);
  if (!decoded.ok) throw new PublishedTextRefusal(`Invalid or ambiguous JSON: ${decoded.reason}`);
  const body = decoded.value;
  if (!isRecord(body)) throw new PublishedTextRefusal('The message must be one document object');
  const { document_number: documentNumber, type, action, title, html_url: readAt } = body;
  if (typeof documentNumber !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.-]{0,39}$/.test(documentNumber))
    throw new PublishedTextRefusal('document_number must be a document number');
  if (typeof type !== 'string' || !type.trim() || type.length > 100)
    throw new PublishedTextRefusal(`Document ${documentNumber} states no type`);
  if (typeof title !== 'string' || !title.trim())
    throw new PublishedTextRefusal(`Document ${documentNumber} has no title`);
  const publishedOn = body.publication_date;
  if (!isCalendarDay(publishedOn))
    throw new PublishedTextRefusal(`Document ${documentNumber} states no publication date`);
  if (typeof readAt !== 'string' || !/^https:\/\/\S{1,980}$/.test(readAt))
    throw new PublishedTextRefusal(`Document ${documentNumber} states no address`);
  if (action !== null && action !== undefined && typeof action !== 'string')
    throw new PublishedTextRefusal(`Document ${documentNumber}: action must be text`);
  const effectiveOn = body.effective_on;
  if (effectiveOn !== null && effectiveOn !== undefined && !isCalendarDay(effectiveOn))
    throw new PublishedTextRefusal(`Document ${documentNumber}: effective_on must be a calendar date`);
  const correctionOf = body.correction_of;
  if (correctionOf !== null && correctionOf !== undefined && typeof correctionOf !== 'string')
    throw new PublishedTextRefusal(`Document ${documentNumber}: correction_of must be a document number`);
  const regulationIdNumbers = strings(body.regulation_id_numbers, 'regulation_id_numbers', 40).slice(0, 20);
  const docketIds = strings(body.docket_ids, 'docket_ids', 200).slice(0, 20);
  const parts = citedParts(body.cfr_references);
  const follows = [
    ...binding.regulationIdNumbers
      .filter((followed) => regulationIdNumbers.some((number) => compared(number) === compared(followed)))
      .map((followed) => `RIN:${followed}`),
    ...binding.docketIds
      .filter((followed) => docketIds.some((docket) => compared(docket).includes(compared(followed))))
      .map((followed) => `DOCKET:${followed}`),
    ...binding.parts
      .filter(
        (followed) =>
          type === 'Rule' &&
          publishedOn >= followed.after &&
          parts.some((part) => part.codeTitle === followed.codeTitle && part.part === followed.part),
      )
      .map((followed) => `${followed.codeTitle}CFR${followed.part}`),
  ];
  if (!follows.length)
    throw new PublishedTextRefusal(
      `Document ${documentNumber} carries no followed regulation identifier number or docket and is not a Rule document citing a followed part`,
    );
  return {
    drafts: [
      {
        type: 'published-text.document',
        version: 1,
        subject: organizationSubject(binding),
        occurredAt: dayStart(publishedOn),
        sourceEventId: `${documentNumber} ${sha256(message.bytes).slice(0, 16)}`,
        values: {
          documentNumber,
          documentType: Object.hasOwn(documentTypes, type) ? documentTypes[type]! : 'other',
          sourceType: type,
          ...(action?.trim() ? { action: action.trim().slice(0, 500) } : {}),
          title: title.trim().slice(0, 500),
          publishedOn,
          ...(effectiveOn ? { effectiveOn } : {}),
          regulationIdNumbers,
          docketIds,
          parts,
          ...(correctionOf?.trim() ? { correctionOf: correctionOf.trim().slice(0, 40) } : {}),
          readAt,
          follows,
        },
      },
    ],
    rejections: [],
    unmapped: [
      ...unknownKeys(body, REGISTER_DOCUMENT_FIELDS),
      ...(Array.isArray(body.cfr_references)
        ? body.cfr_references.flatMap((reference, index) =>
            isRecord(reference) ? unknownKeys(reference, ['title', 'part'], 'cfr_references', index) : [],
          )
        : []),
    ],
  };
}

export const translatePublishedRegisterDocuments: TranslateFunction<PublicationsBinding> = (message, context) => {
  try {
    return translate(message, context);
  } catch (error) {
    if (error instanceof PublishedTextRefusal) return rejected(error.message);
    return rejected(`Could not read the message: ${(error as Error).message}`);
  }
};

export const publishedRegisterDocumentsAdapter: ObservationAdapter<PublicationsBinding> = {
  descriptor: publishedRegisterDocumentsDescriptor,
  translate: translatePublishedRegisterDocuments,
};

const fields = REGISTER_DOCUMENT_FIELDS.map((field) => `fields[]=${field}`).join('&');
const search = (conditions: string) => `/api/v1/documents.json?${conditions}&order=oldest&per_page=100&${fields}`;

/** The path and query of each search one read makes: by identifier number, by docket, and Rule documents by part. */
export function registerSearchPaths(binding: Omit<PublicationsBinding, 'organizationId'>): string[] {
  return [
    ...binding.regulationIdNumbers.map((number) => search(`conditions[regulation_id_number]=${number}`)),
    ...binding.docketIds.map((docket) => search(`conditions[docket_id]=${docket}`)),
    ...binding.parts.map((part) =>
      search(
        `conditions[cfr][title]=${part.codeTitle}&conditions[cfr][part]=${part.part}&conditions[type][]=RULE&conditions[publication_date][gte]=${part.after}`,
      ),
    ),
  ];
}

/** Each document of a search's answer as its own exact bytes; none when the search found none. Throws otherwise. */
export const registerDocumentParts = (bytes: Uint8Array): Uint8Array[] =>
  answerElements(bytes, 'results', (answer) => (answer as { count?: unknown }).count === 0);

/** The address of a search's next page, as the answer gives it, or undefined at the last. */
export function registerNextPage(bytes: Uint8Array): string | undefined {
  try {
    const next = (JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as { next_page_url?: unknown })
      .next_page_url;
    return typeof next === 'string' && next ? next : undefined;
  } catch {
    return undefined;
  }
}
