import type { RulePackPublishedAs, RulePackVersion } from '@ledger/contracts';
import type { PoolClient } from '@ledger/persistence';
import { standingAdoptionRecords } from './adoptions.js';
import { noticeKey, type NoticePublishedText, type NoticeRecord } from './notice-content.js';
import { noticeOrganization, noticePath, queueNotices, type NoticeDraft } from './notices.js';
import {
  publishedDay,
  publishedFacts,
  publishedTextEntries,
  quotedAction,
  type AmendmentFact,
  type PublishedFacts,
  type PublishedTextEntry,
} from './published-text.js';
import { rulePackPublishedAs } from './rule-pack-registry.js';

/**
 * The notices about published text (docs/design/published-text-changes.md), written by the periodic pass for the
 * people who may adopt packs: one per amendment (a part, the date the publisher gives it and the date it issued it),
 * one per document of a rulemaking, one when the Code holds a part a pack quotes as a proposal. Each key names its
 * cause, so a second pass writes nothing new.
 */

/** What a notice names the pack as: its title and version, as the catalogue shows them. */
const packName = (pack: Pick<RulePackVersion, 'title' | 'version'>) => `“${pack.title}” version ${pack.version}`;

function packRecord(pack: RulePackVersion): NoticeRecord {
  return {
    label: 'Rule pack',
    id: pack.packId,
    reference: pack.packId,
    title: pack.title,
    path: noticePath('rules', 'coverage', pack.packId),
  };
}

const listed = (items: readonly string[]) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

interface Amendment {
  effectiveOn: string;
  issuedOn: string;
  facts: AmendmentFact[];
}

/** The versions beside a pack's rules, one group per date the publisher gives and date it issued them. */
function amendmentsOf(entry: PublishedTextEntry): Amendment[] {
  const groups = new Map<string, Amendment>();
  for (const changes of entry.changes.values())
    for (const { fact } of changes) {
      const { effectiveOn, issuedOn } = fact.values;
      const group = groups.get(`${effectiveOn}\n${issuedOn}`) ?? { effectiveOn, issuedOn, facts: [] };
      if (!group.facts.includes(fact)) group.facts.push(fact);
      groups.set(`${effectiveOn}\n${issuedOn}`, group);
    }
  return [...groups.values()];
}

/**
 * Whether everything a publisher's answer held with these facts is on file: an answered read received after them. A
 * read is handed over after what it read, so until one is on file a pass might see half of an amendment.
 */
const settled = (received: readonly string[], answered: { receivedAt: string } | undefined) =>
  answered !== undefined && received.every((at) => at <= answered.receivedAt);

function amendedText(
  pack: RulePackVersion,
  publication: Extract<RulePackPublishedAs['publication'], { kind: 'code' }>,
  amendment: Amendment,
): NoticePublishedText {
  const cite = `${publication.title} CFR`;
  const sections = (facts: AmendmentFact[]) =>
    listed(
      facts.map(({ values }) => `§ ${values.identifier}`).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })),
    );
  const removed = amendment.facts.filter(({ values }) => values.removed);
  const amended = amendment.facts.filter(({ values }) => !values.removed);
  const day = publishedDay(amendment.effectiveOn);
  const late = amendment.effectiveOn <= publication.editionDate;
  const clauses = [
    ...(amended.length
      ? [
          late
            ? `A change to the published text of ${cite} ${sections(amended)}, dated ${day}, was issued on ${publishedDay(amendment.issuedOn)}`
            : `The published text of ${cite} ${sections(amended)} was amended on ${day}`,
        ]
      : []),
    ...(removed.length
      ? [
          amended.length
            ? `${sections(removed)} ${removed.length === 1 ? 'was' : 'were'} removed from it that day`
            : `${cite} ${sections(removed)} ${removed.length === 1 ? 'was' : 'were'} removed from the published text on ${day}`,
        ]
      : []),
  ];
  return {
    subject: `The published text of ${cite} Part ${publication.part} changed on ${day}`,
    sentence: `${clauses.join(', and ')}, after the edition ${packName(pack)} quotes (${publishedDay(publication.editionDate)}).`,
    addresses: amendment.facts.flatMap(({ values }) => (values.readAt ? [values.readAt] : [])),
    facts: {
      codeTitle: String(publication.title),
      part: publication.part,
      editionDate: publication.editionDate,
      effectiveOn: amendment.effectiveOn,
      issuedOn: amendment.issuedOn,
      sections: amendment.facts.map(({ values }) => ({ identifier: values.identifier, removed: values.removed })),
      pack: { packId: pack.packId, version: pack.version },
    },
  };
}

function entryDrafts(
  pack: RulePackVersion,
  entry: PublishedTextEntry,
  facts: PublishedFacts,
): Omit<NoticeDraft, 'recipientId'>[] {
  const { publication } = entry.coverage;
  const record = packRecord(pack);
  const drafts: Omit<NoticeDraft, 'recipientId'>[] = [];
  const amendments = amendmentsOf(entry).filter((amendment) =>
    settled(
      amendment.facts.map((fact) => fact.receivedAt),
      entry.answered.code,
    ),
  );
  if (publication.kind === 'code') {
    for (const amendment of amendments)
      drafts.push({
        key: noticeKey([
          'published-text.amended',
          publication.title,
          publication.part,
          amendment.effectiveOn,
          amendment.issuedOn,
        ]),
        event: 'published-text.amended',
        record,
        publishedText: amendedText(pack, publication, amendment),
      });
    return drafts;
  }
  const rulemaking = `RIN ${publication.regulationIdNumbers[0]}`;
  const proposal = publishedDay(publication.quotedDocument.publishedOn);
  if (publication.proposes) {
    const part = `${publication.proposes.title} CFR Part ${publication.proposes.part}`;
    for (const amendment of amendments)
      drafts.push({
        key: noticeKey([
          'published-text.in-code',
          publication.proposes.title,
          publication.proposes.part,
          amendment.effectiveOn,
          amendment.issuedOn,
        ]),
        event: 'published-text.in-code',
        record,
        publishedText: {
          subject: `${part} is now published in the Code of Federal Regulations (rulemaking ${rulemaking}, ${pack.title})`,
          sentence: `${part} is now published in the Code of Federal Regulations, with text dated ${publishedDay(amendment.effectiveOn)}. ${packName(pack)} quotes the proposal of ${proposal}.`,
          addresses: amendment.facts.flatMap(({ values }) => (values.readAt ? [values.readAt] : [])).slice(0, 20),
          facts: {
            codeTitle: String(publication.proposes.title),
            part: publication.proposes.part,
            effectiveOn: amendment.effectiveOn,
            issuedOn: amendment.issuedOn,
            sections: amendment.facts.map(({ values }) => ({ identifier: values.identifier, removed: values.removed })),
            regulationIdNumbers: publication.regulationIdNumbers,
            pack: { packId: pack.packId, version: pack.version },
          },
        },
      });
  }
  // The day the organization first had an answered read of this rulemaking: a document of another type than Rule
  // published before it is history, listed on the screen and not announced.
  const firstRead = [
    ...publication.regulationIdNumbers.map((number) => facts.firstRegisterRead[`RIN:${number}`]),
    facts.firstRegisterRead[`DOCKET:${publication.docketId}`],
  ]
    .filter((at): at is string => at !== undefined)
    .sort()[0];
  for (const { fact, relation } of entry.documents) {
    if (!settled([fact.receivedAt], entry.answered.register)) continue;
    const { values } = fact;
    const rule = values.documentType === 'rule';
    if (!rule && (firstRead === undefined || values.publishedOn < firstRead.slice(0, 10))) continue;
    const where =
      relation === 'cites_part' && publication.proposes
        ? `that cites ${publication.proposes.title} CFR Part ${publication.proposes.part}, the part the rulemaking ${packName(pack)} quotes (${rulemaking}) proposes`
        : `in the rulemaking ${packName(pack)} quotes (${rulemaking})`;
    drafts.push({
      key: noticeKey(['published-text.document', values.documentNumber]),
      event: 'published-text.document',
      record,
      publishedText: {
        subject: `A document of type ${values.sourceType} was published ${relation === 'cites_part' ? 'citing the part proposed in' : 'in'} rulemaking ${rulemaking} (${pack.title})`,
        sentence: [
          `The Federal Register published a document of type ${values.sourceType} on ${publishedDay(values.publishedOn)} ${where}.`,
          values.action ? `Its action line reads ${quotedAction(values.action)}` : 'It gives no action line.',
          ...(values.correctionOf ? [`It is published as a correction of document ${values.correctionOf}.`] : []),
        ].join(' '),
        addresses: [values.readAt],
        facts: {
          documentNumber: values.documentNumber,
          documentType: values.documentType,
          sourceType: values.sourceType,
          action: values.action ?? null,
          publishedOn: values.publishedOn,
          effectiveOn: values.effectiveOn ?? null,
          correctionOf: values.correctionOf ?? null,
          regulationIdNumbers: publication.regulationIdNumbers,
          docketId: publication.docketId,
          pack: { packId: pack.packId, version: pack.version },
        },
      },
    });
  }
  return drafts;
}

/**
 * The notices one pack version's publications give rise to, without their recipients. Pure: the same facts give the
 * same drafts, and a key written before is skipped by the outbox.
 */
export function publishedTextDrafts(
  pack: RulePackVersion,
  publishedAs: readonly RulePackPublishedAs[],
  facts: PublishedFacts,
  now: string,
  timeZone: string,
): Omit<NoticeDraft, 'recipientId'>[] {
  return publishedTextEntries(pack, publishedAs, facts, now, timeZone).flatMap((entry) =>
    entryDrafts(pack, entry, facts),
  );
}

/** Writes the published-text notices of one organization. Returns how many were written. */
export async function writePublishedTextNotices(client: PoolClient, tenantId: string): Promise<number> {
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now.toISOString();
  const adopted = (await standingAdoptionRecords(client, tenantId, now))
    .map(({ pack }) => ({ pack, publishedAs: rulePackPublishedAs(pack.packId, pack.version) }))
    .filter(({ publishedAs }) => publishedAs.length);
  if (!adopted.length) return 0;
  const facts = await publishedFacts(client, tenantId);
  if (!facts.amendments.length && !facts.documents.length) return 0;
  const { timeZone } = await noticeOrganization(client, tenantId);
  // One notice per cause, whichever adopted pack version names it first (the highest version of each pack).
  const drafts = new Map<string, Omit<NoticeDraft, 'recipientId'>>();
  for (const { pack, publishedAs } of adopted)
    for (const draft of publishedTextDrafts(pack, publishedAs, facts, now, timeZone))
      if (!drafts.has(draft.key)) drafts.set(draft.key, draft);
  if (!drafts.size) return 0;
  const adopters = (
    await client.query<{ id: string }>(
      `SELECT id FROM principals WHERE tenant_id=$1 AND active AND kind='human' AND 'pack:adopt'=ANY(capabilities)
       ORDER BY id`,
      [tenantId],
    )
  ).rows;
  return queueNotices(
    client,
    tenantId,
    adopters.flatMap(({ id }) => [...drafts.values()].map((draft) => ({ ...draft, recipientId: id }))),
  );
}
