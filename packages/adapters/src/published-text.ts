import type { PublishedTextReadObservationV1 } from '@ledger/contracts';
import {
  type ObservationDraft,
  type TranslationResult,
  type VendorMessage,
  decodeStrictJson,
  unknownKeys,
} from './adapter-contract.js';
import { READ_ATTEMPT_CONTENT_TYPE, jsonArrayElements, jsonMemberBytes } from './source-transports.js';

// What the two adapters that read publishers of regulation text share (docs/design/published-text-changes.md): the
// --publications setting, the organization their observations are about, and the record of each read.

/** A part of the Code followed: versions dated or issued after the day are recorded. */
export interface FollowedPart {
  readonly codeTitle: string;
  readonly part: string;
  readonly after: string;
}

export interface PublicationsBinding {
  /** The Ledger id of the organization the observations are about. */
  readonly organizationId: string;
  readonly parts: readonly FollowedPart[];
  readonly regulationIdNumbers: readonly string[];
  readonly docketIds: readonly string[];
}

export class PublishedTextRefusal extends Error {}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PART = /^([1-9]\d?)CFR([0-9][0-9A-Za-z]{0,9})@(\d{4}-\d{2}-\d{2})$/;
const RIN = /^RIN:(\d{4}-[A-Z]{2}\d{2})$/;
const DOCKET = /^DOCKET:([A-Z0-9][A-Z0-9-]{2,60})$/;
export const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isCalendarDay = (value: unknown): value is string =>
  typeof value === 'string' &&
  CALENDAR_DAY.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/**
 * Reads the --publications setting: entries separated by semicolons. `14CFR107@2026-01-01` follows a part of the
 * Code for versions after a day; `RIN:2120-AL82` and `DOCKET:FAA-2025-1908` follow a rulemaking. Each adapter takes
 * the same setting and reads what it can: the Code for parts, the Federal Register for rulemakings and for documents
 * that cite a part. `pnpm ledger coverage` prints the value for the packs an organization has adopted.
 */
export function parsePublications(text: string): Omit<PublicationsBinding, 'organizationId'> {
  const entries = text
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length) throw new Error('name at least one publication, such as 14CFR107@2026-01-01 or RIN:2120-AL82');
  if (entries.length > 50) throw new Error('name at most 50 publications');
  const parts: FollowedPart[] = [];
  const regulationIdNumbers: string[] = [];
  const docketIds: string[] = [];
  for (const entry of entries) {
    const part = PART.exec(entry);
    const number = RIN.exec(entry);
    const docket = DOCKET.exec(entry);
    if (part) {
      if (!isCalendarDay(part[3])) throw new Error(`${entry}: ${part[3]} is not a calendar date`);
      if (parts.some((held) => held.codeTitle === part[1] && held.part === part[2]))
        throw new Error(`${part[1]} CFR Part ${part[2]} is named twice`);
      parts.push({ codeTitle: part[1]!, part: part[2]!, after: part[3]! });
    } else if (number) {
      if (!regulationIdNumbers.includes(number[1]!)) regulationIdNumbers.push(number[1]!);
    } else if (docket) {
      if (!docketIds.includes(docket[1]!)) docketIds.push(docket[1]!);
    } else
      throw new Error(
        `${entry} is not TITLE CFR PART @ DAY written as 14CFR107@2026-01-01, nor RIN:2120-AL82, nor DOCKET:FAA-2025-1908`,
      );
  }
  return { parts, regulationIdNumbers, docketIds };
}

export function organizationSubject(binding: PublicationsBinding) {
  if (!binding.organizationId)
    throw new PublishedTextRefusal('Ledger did not say which organization this source is of');
  return { kind: 'organization', id: binding.organizationId, scope: 'ledger' } as const;
}

export const dayStart = (day: string) => `${day}T00:00:00Z`;

/** The exact bytes of each element of the array an answer holds under one key; throws when the answer is not that. */
export function answerElements(bytes: Uint8Array, key: string, absentWhen?: (answer: object) => boolean): Uint8Array[] {
  let answer: unknown;
  try {
    answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('the answer is not JSON');
  }
  if (!isRecord(answer)) throw new Error('the answer is not a JSON object');
  if (!Object.hasOwn(answer, key)) {
    if (absentWhen?.(answer)) return [];
    throw new Error(`the answer holds no ${key}`);
  }
  const array = jsonMemberBytes(bytes, [key]);
  const elements = array && jsonArrayElements(array);
  if (!elements) throw new Error(`the answer's ${key} is not a list`);
  return elements;
}

const attemptKeys = ['readAttempt', 'at', 'outcome', 'reason'];

/**
 * The read a message from the transport states, as a published-text.read draft; undefined when the message is the
 * publisher's own. The retained original of a read is the reading process's statement, not bytes from the publisher.
 */
export function translateReadAttempt(
  message: VendorMessage,
  binding: PublicationsBinding,
  reads: PublishedTextReadObservationV1['values']['interface'],
  following: PublishedTextReadObservationV1['values']['following'],
): TranslationResult | undefined {
  if (message.contentType !== READ_ATTEMPT_CONTENT_TYPE) return undefined;
  const decoded = decodeStrictJson(message.bytes, 4096);
  if (!decoded.ok) throw new PublishedTextRefusal(`Invalid or ambiguous JSON: ${decoded.reason}`);
  const body = decoded.value;
  if (!isRecord(body) || body.readAttempt !== 1) throw new PublishedTextRefusal('The message is not a read attempt');
  if (unknownKeys(body, attemptKeys).length) throw new PublishedTextRefusal('The read attempt holds an unknown field');
  const { at, outcome, reason } = body;
  if (
    typeof at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(at) ||
    Number.isNaN(Date.parse(at))
  )
    throw new PublishedTextRefusal('The read attempt does not state when it ended');
  if (outcome !== 'answered' && outcome !== 'failed')
    throw new PublishedTextRefusal('The read attempt does not state whether the publisher answered');
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim()))
    throw new PublishedTextRefusal('The read attempt’s reason is not text');
  const draft: ObservationDraft = {
    type: 'published-text.read',
    version: 1,
    subject: organizationSubject(binding),
    occurredAt: at,
    values: {
      interface: reads,
      following,
      outcome,
      ...(outcome === 'failed' ? { reason: (reason ?? 'the read failed').slice(0, 300) } : {}),
    },
    extraLimitations: [
      'This is the reading process’s own statement of one read. Its retained original is that statement; it holds no bytes from the publisher.',
    ],
  };
  return { drafts: [draft], rejections: [], unmapped: [] };
}
