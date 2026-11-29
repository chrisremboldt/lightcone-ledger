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
 * The versions of a part's sections that the Code of Federal Regulations' own interface lists, one version per
 * message: each version dated or issued after the configured day is recorded about the organization, with the date
 * the publisher gives it, the date it issued it and whether it marks the section removed. And each read of the
 * interface, answered or failed.
 */
export const publishedCodeAmendmentsDescriptor: AdapterDescriptor = {
  id: 'published-code-amendments',
  version: '1.0.0',
  source: {
    vendor: 'Office of the Federal Register',
    product: 'Electronic Code of Federal Regulations (ecfr.gov), versioner interface',
    interface:
      'HTTPS GET /api/versioner/v1/versions/title-{title}.json?part={part}, a JSON list of every version of every section of the part, one version per message',
  },
  produces: [
    { type: 'published-text.amendment', version: 1 },
    { type: 'published-text.read', version: 1 },
  ],
  fidelity: 'captured_source_replay',
  limitations: [
    'Built against answers fetched from the live public service on 2026-11-29 and run against it for no length of time: it is not checked against a long-running poll, the service’s request limits or an outage.',
    'A version is recorded when the publisher marks it substantive or removed and dates or issues it after the configured day. A version the publisher marks as not substantive is the same content issued again and is not recorded; that mark is the publisher’s and is read as given.',
    'Only the section is known: the interface does not say which paragraph changed, what changed, or which document made the change.',
    'A section the publisher empties may not be marked removed: it can be listed as a version whose heading reads “[Reserved]”. The heading is carried as published. A section given a new number is listed as removed or emptied under the old number, and the interface does not say where its words went.',
    'The address for a person to read the section as of the version’s date is built from the publisher’s own address pattern; the adapter does not read it.',
    'A version on file says nothing about any rule that quotes the section. Whether the new text changes what a rule should check is a person’s reading.',
  ],
  documentation: [
    {
      reference:
        'The versioner interface of ecfr.gov (/api/versioner/v1), its published description at ecfr.gov/developers/documentation/api/v1, and answers fetched 2026-11-29. Recorded under apps/emulators/recordings/published-code-2026-11-29.',
    },
  ],
};

const MESSAGE_MAX_BYTES = 16 * 1024;
const versionKeys = [
  'title',
  'part',
  'type',
  'identifier',
  'name',
  'amendment_date',
  'issue_date',
  'removed',
  'substantive',
];
const READABLE_SECTION = /^[0-9][0-9A-Za-z.-]{0,40}$/;

const text = (value: unknown, what: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new PublishedTextRefusal(`${what} must be text of at most ${max} characters`);
  return value;
};

function translate(
  message: Parameters<TranslateFunction<PublicationsBinding>>[0],
  context: Parameters<TranslateFunction<PublicationsBinding>>[1],
): TranslationResult {
  const { binding } = context;
  const read = translateReadAttempt(message, binding, 'code_versions', {
    parts: binding.parts.map((part) => ({ ...part })),
    regulationIdNumbers: [],
    docketIds: [],
  });
  if (read) return read;
  const decoded = decodeStrictJson(message.bytes, MESSAGE_MAX_BYTES);
  if (!decoded.ok) throw new PublishedTextRefusal(`Invalid or ambiguous JSON: ${decoded.reason}`);
  const body = decoded.value;
  if (!isRecord(body)) throw new PublishedTextRefusal('The message must be one version object');
  const codeTitle = text(body.title, 'title', 2);
  const part = text(body.part, 'part', 10);
  const identifier = text(body.identifier, 'identifier', 200);
  const heading = text(body.name, 'name', 2000).replace(/\s+/g, ' ').trim().slice(0, 500);
  const { amendment_date: effectiveOn, issue_date: issuedOn, removed, substantive, type } = body;
  if (!isCalendarDay(effectiveOn)) throw new PublishedTextRefusal('amendment_date must be a calendar date');
  if (!isCalendarDay(issuedOn)) throw new PublishedTextRefusal('issue_date must be a calendar date');
  if (typeof removed !== 'boolean' || typeof substantive !== 'boolean')
    throw new PublishedTextRefusal('removed and substantive must each be true or false');
  if (typeof type !== 'string') throw new PublishedTextRefusal('type must be text');
  const followed = binding.parts.find((item) => item.codeTitle === codeTitle && item.part === part);
  const unmapped = unknownKeys(body, versionKeys);
  // Not a refusal: a version of another part, of a unit that is no section, issued again unchanged, or not after the
  // configured day is simply not something this source records.
  if (!followed || (type !== 'section' && type !== 'appendix')) return { drafts: [], rejections: [], unmapped };
  if (!(substantive || removed) || !(effectiveOn > followed.after || issuedOn > followed.after))
    return { drafts: [], rejections: [], unmapped };
  const event = `${codeTitle} CFR ${identifier} ${effectiveOn} ${issuedOn}`;
  const digest = sha256(message.bytes);
  return {
    drafts: [
      {
        type: 'published-text.amendment',
        version: 1,
        subject: organizationSubject(binding),
        occurredAt: dayStart(effectiveOn),
        sourceEventId:
          event.length > 180 ? `${codeTitle} CFR ${digest.slice(0, 40)}` : `${event} ${digest.slice(0, 16)}`,
        values: {
          codeTitle,
          part,
          unit: type,
          identifier,
          heading,
          effectiveOn,
          issuedOn,
          removed,
          ...(type === 'section' && READABLE_SECTION.test(identifier)
            ? { readAt: `https://www.ecfr.gov/on/${effectiveOn}/title-${codeTitle}/section-${identifier}` }
            : {}),
        },
      },
    ],
    rejections: [],
    unmapped,
  };
}

export const translatePublishedCodeAmendments: TranslateFunction<PublicationsBinding> = (message, context) => {
  try {
    return translate(message, context);
  } catch (error) {
    if (error instanceof PublishedTextRefusal) return rejected(error.message);
    return rejected(`Could not read the message: ${(error as Error).message}`);
  }
};

export const publishedCodeAmendmentsAdapter: ObservationAdapter<PublicationsBinding> = {
  descriptor: publishedCodeAmendmentsDescriptor,
  translate: translatePublishedCodeAmendments,
};

/** The path and query the versions of one part are read at. */
export const codeVersionsPath = (part: { codeTitle: string; part: string }) =>
  `/api/versioner/v1/versions/title-${part.codeTitle}.json?part=${encodeURIComponent(part.part)}`;

/** Each version of an answer as its own exact bytes. Throws when the answer is not a list of versions. */
export const codeVersionParts = (bytes: Uint8Array): Uint8Array[] => answerElements(bytes, 'content_versions');
