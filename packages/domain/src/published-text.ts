import {
  PUBLISHED_TEXT_READ_OLD_HOURS,
  type PublishedDocumentLine,
  type PublishedTextAmendmentObservationV1,
  type PublishedTextCoverage,
  type PublishedTextDocumentObservationV1,
  type PublishedTextReadObservationV1,
  type RulePackPublishedAs,
  type RulePackVersion,
  type TextChange,
} from '@ledger/contracts';
import type { PoolClient } from '@ledger/persistence';
import { noticeTime } from './notice-content.js';
import { leavesQuoting, quotedSection } from './rule-pack-registry.js';

/**
 * What a publisher has listed since the text a pack quotes (docs/design/published-text-changes.md): the join of what
 * a pack version says about where its text is published with the observations on file about the organization, and
 * the sentences a person reads. Everything but the one read of the database is pure. Nothing here changes a rule, a
 * result or a finding, and no sentence says a pack is wrong, out of date or superseded.
 */

export interface AmendmentFact {
  values: PublishedTextAmendmentObservationV1['values'];
  receivedAt: string;
}
export interface DocumentFact {
  values: PublishedTextDocumentObservationV1['values'];
  receivedAt: string;
}
export interface ReadFact {
  values: PublishedTextReadObservationV1['values'];
  at: string;
  receivedAt: string;
}
export interface PublishedFacts {
  amendments: AmendmentFact[];
  documents: DocumentFact[];
  /** Newest first. */
  reads: ReadFact[];
  /** The first answered read of the Federal Register, by regulation identifier number or docket it followed. */
  firstRegisterRead: Record<string, string>;
}

const READ_LIMIT = 200;
const FACT_LIMIT = 5000;
const current = `AND NOT EXISTS(SELECT 1 FROM observations rep WHERE rep.tenant_id=o.tenant_id AND rep.replaces_observation_id=o.id)
  AND NOT EXISTS(SELECT 1 FROM observation_withdrawals w WHERE w.tenant_id=o.tenant_id AND w.observation_id=o.id)`;

/** What is on file about the organization from the publishers of regulation text. A read: it takes no lock. */
export async function publishedFacts(client: PoolClient, tenantId: string): Promise<PublishedFacts> {
  const organization = `organization:${tenantId}`;
  const rows = async <Values>(type: string, order: string, limit: number, where = '') =>
    (
      await client.query<{ id: string; observation: { values: Values }; occurred_at: Date; received_at: Date }>(
        `SELECT o.id,o.observation,o.occurred_at,o.received_at FROM observations o
         WHERE o.tenant_id=$1 AND o.observation_type=$2 AND o.subject_ledger_id=$3 ${where} ${current}
         ORDER BY ${order} LIMIT $4`,
        [tenantId, type, organization, limit],
      )
    ).rows.map((row) => ({
      id: row.id,
      values: row.observation.values,
      at: row.occurred_at.toISOString(),
      receivedAt: row.received_at.toISOString(),
    }));
  // Of each publisher, the latest reads and the latest answered ones: a long run of failed reads must not hide
  // the last answer.
  const latest: (ReadFact & { id: string })[] = [];
  for (const reads of ['code_versions', 'register_documents'])
    for (const answered of ['', `AND o.observation->'values'->>'outcome'='answered'`])
      latest.push(
        ...(await rows<ReadFact['values']>(
          'published-text.read',
          'o.occurred_at DESC,o.id DESC',
          READ_LIMIT,
          `AND o.observation->'values'->>'interface'='${reads}' ${answered}`,
        )),
      );
  const reads = [...new Map(latest.map((read) => [read.id, read])).values()].sort(
    (a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id),
  );
  const first = await client.query<{ followed: string; at: Date }>(
    `SELECT f.followed,MIN(o.occurred_at) AS at FROM observations o
     CROSS JOIN LATERAL(
       SELECT 'RIN:'||jsonb_array_elements_text(o.observation->'values'->'following'->'regulationIdNumbers')
       UNION ALL
       SELECT 'DOCKET:'||jsonb_array_elements_text(o.observation->'values'->'following'->'docketIds')) f(followed)
     WHERE o.tenant_id=$1 AND o.observation_type='published-text.read' AND o.subject_ledger_id=$2
       AND o.observation->'values'->>'interface'='register_documents'
       AND o.observation->'values'->>'outcome'='answered' ${current}
     GROUP BY f.followed`,
    [tenantId, organization],
  );
  return {
    amendments: await rows<AmendmentFact['values']>('published-text.amendment', 'o.received_at,o.id', FACT_LIMIT),
    documents: await rows<DocumentFact['values']>('published-text.document', 'o.received_at,o.id', FACT_LIMIT),
    reads,
    firstRegisterRead: Object.fromEntries(first.rows.map((row) => [row.followed, row.at.toISOString()])),
  };
}

/** A calendar date as published, such as 2026-03-16, as 16 March 2026. No time zone moves it. */
export function publishedDay(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(
    date,
  );
}

const oneSpaced = (text: string) => text.replace(/\s+/g, ' ').trim();
/** A heading for comparison: runs of spaces made one, and the full stop the publisher ends a heading with dropped. */
const comparedHeading = (text: string) => oneSpaced(text).replace(/\.$/, '');
const sectionSign = (identifier: string) => `§ ${identifier}`;
const partName = (title: number | string, part: string) => `${title} CFR Part ${part}`;

/** The entry of an adapter's --publications setting that follows a part from a day. */
export const followedPart = (title: number | string, part: string, after: string) => `${title}CFR${part}@${after}`;

interface ReadState {
  last?: ReadFact;
  lastAnswered?: ReadFact;
}

function readState(reads: readonly ReadFact[], covers: (read: ReadFact) => boolean): ReadState {
  const covering = reads.filter(covers);
  const lastAnswered = covering.find((read) => read.values.outcome === 'answered');
  return { ...(covering[0] ? { last: covering[0] } : {}), ...(lastAnswered ? { lastAnswered } : {}) };
}

interface ReadWords {
  /** The publisher as a sentence names it mid-sentence, such as "the publisher". */
  name: string;
  /** What the publisher lists, after "lists" or "listed". */
  lists: string;
  /** What nothing says when the publisher has never answered, after "whether". */
  unknown: string;
}

/**
 * When a publisher was last read and what it listed then. There is no sentence here that says what a publisher lists
 * without the time of the read it rests on.
 */
export function readSentence(state: ReadState, words: ReadWords, now: string, timeZone: string): string {
  const { name } = words;
  const Name = `${name[0]!.toUpperCase()}${name.slice(1)}`;
  const { last, lastAnswered } = state;
  if (!last) return `No read of ${name} is on file, so nothing here says whether ${words.unknown}.`;
  const old = Date.parse(now) - Date.parse(last.at) > PUBLISHED_TEXT_READ_OLD_HOURS * 3_600_000;
  const at = (read: ReadFact) => noticeTime(read.at, timeZone);
  if (last.values.outcome === 'answered')
    return old
      ? `${Name} has not been read since ${at(last)}. It then listed ${words.lists}.`
      : `${Name} was last read on ${at(last)} and lists ${words.lists}.`;
  const failed = `the last read, on ${at(last)}, failed (${last.values.reason ?? 'no reason was recorded'})`;
  const since = old ? ` ${Name} has not been read since.` : '';
  return lastAnswered
    ? `${Name} did not answer: ${failed}. It last answered on ${at(lastAnswered)} and then listed ${words.lists}.${since}`
    : `${Name} has been asked and has not answered: ${failed}. Nothing here says whether ${words.unknown}.${since}`;
}

/** One version of a section, the one received last when the publisher listed the same section and date twice. */
function latestVersions(amendments: readonly AmendmentFact[]): AmendmentFact[] {
  const kept = new Map<string, AmendmentFact>();
  for (const amendment of amendments) {
    const key = `${amendment.values.identifier}\n${amendment.values.effectiveOn}`;
    const held = kept.get(key);
    if (!held || held.receivedAt <= amendment.receivedAt) kept.set(key, amendment);
  }
  return [...kept.values()].sort(
    (a, b) =>
      b.values.effectiveOn.localeCompare(a.values.effectiveOn) || b.values.issuedOn.localeCompare(a.values.issuedOn),
  );
}

/** The sentence beside a rule for one version of the section it quotes. It states the publisher's dates and no more. */
export function textChangeSentence(
  amendment: AmendmentFact['values'],
  quoted: { edition?: string; proposalOf?: string; heading?: string },
): string {
  const section = sectionSign(amendment.identifier);
  if (amendment.removed)
    return `${section} was removed from the published text on ${publishedDay(amendment.effectiveOn)}, after the ${quoted.proposalOf ? 'proposal' : 'edition'} this pack quotes. The publisher’s interface does not say whether its words moved to another section.`;
  if (quoted.proposalOf)
    return `${section} is now published in the Code of Federal Regulations, with text dated ${publishedDay(amendment.effectiveOn)}. This pack quotes the proposal of ${publishedDay(quoted.proposalOf)}, not that text.`;
  const heading =
    quoted.heading !== undefined && comparedHeading(quoted.heading) !== comparedHeading(amendment.heading)
      ? ` The publisher now heads it “${oneSpaced(amendment.heading)}”.`
      : '';
  if (quoted.edition !== undefined && amendment.effectiveOn <= quoted.edition)
    return `A change to the published text of ${section}, dated ${publishedDay(amendment.effectiveOn)}, was issued on ${publishedDay(amendment.issuedOn)}, after the edition this pack quotes.${heading}`;
  return `The published text of ${section} was amended on ${publishedDay(amendment.effectiveOn)}, after the edition this pack quotes.${heading}`;
}

/** The publisher's action line in quotation marks, ending a sentence: its own full stop, or one after the marks. */
export function quotedAction(action: string): string {
  const words = oneSpaced(action);
  return `“${words}”${/[.!?]$/.test(words) ? '' : '.'}`;
}

/** A document as the list under a pack shows it: its date, the publisher's type and its action line, quoted. */
export function documentLine(document: DocumentFact['values']): string {
  return `${publishedDay(document.publishedOn)} · ${document.sourceType} · ${document.action ? `“${oneSpaced(document.action)}”` : 'no action line'}`;
}

/** Where a document stands to a rulemaking: carrying its identifiers, or only citing the part it proposes. */
function documentRelation(
  document: DocumentFact['values'],
  publication: Extract<RulePackPublishedAs['publication'], { kind: 'rulemaking' }>,
): 'in_rulemaking' | 'cites_part' | undefined {
  const identifiers = [
    ...publication.regulationIdNumbers.map((number) => `RIN:${number}`),
    `DOCKET:${publication.docketId}`,
  ];
  if (document.follows.some((entry) => identifiers.includes(entry))) return 'in_rulemaking';
  const proposed = publication.proposes;
  return proposed &&
    document.documentType === 'rule' &&
    document.parts.some((part) => part.codeTitle === String(proposed.title) && part.part === proposed.part)
    ? 'cites_part'
    : undefined;
}

/**
 * What Ledger says of a document of the publisher's type Rule. The type is the publisher's; the action line is the
 * publisher's words in quotation marks. Ledger's own words never call the document a final rule.
 */
export function ruleDocumentSentence(
  document: DocumentFact['values'],
  publication: Extract<RulePackPublishedAs['publication'], { kind: 'rulemaking' }>,
): string {
  const where =
    documentRelation(document, publication) === 'cites_part' && publication.proposes
      ? `that cites ${partName(publication.proposes.title, publication.proposes.part)}, the part this rulemaking proposes`
      : 'in this rulemaking';
  return [
    `On ${publishedDay(document.publishedOn)} the Federal Register published a document of type ${document.sourceType} ${where}.`,
    document.action ? `Its action line reads ${quotedAction(document.action)}` : 'It gives no action line.',
    ...(document.effectiveOn ? [`It states an effective date of ${publishedDay(document.effectiveOn)}.`] : []),
    ...(document.correctionOf ? [`It is published as a correction of document ${document.correctionOf}.`] : []),
    `This pack quotes the proposal of ${publishedDay(publication.quotedDocument.publishedOn)}.`,
  ].join(' ');
}

/** The versions of one part's sections a pack's rules quote, by rule, and the amendments behind them. */
function quotedChanges(
  pack: RulePackVersion,
  entry: RulePackPublishedAs,
  amendments: readonly AmendmentFact[],
  quoted: { edition?: string; proposalOf?: string },
): { byRule: Map<string, { change: TextChange; fact: AmendmentFact }[]>; sections: Set<string> } {
  const versions = latestVersions(amendments);
  const byRule = new Map<string, { change: TextChange; fact: AmendmentFact }[]>();
  const sections = new Set<string>();
  for (const leaf of leavesQuoting(pack, entry)) {
    const section = quotedSection(leaf, entry);
    const heading = pack.sections?.find((item) => item.id === leaf.section)?.title;
    const changes = versions
      .filter((fact) => fact.values.identifier === section)
      .map((fact) => ({
        fact,
        change: {
          section: fact.values.identifier,
          effectiveOn: fact.values.effectiveOn,
          issuedOn: fact.values.issuedOn,
          removed: fact.values.removed,
          sentence: textChangeSentence(fact.values, { ...quoted, ...(heading ? { heading } : {}) }),
          ...(fact.values.readAt ? { readAt: fact.values.readAt } : {}),
        },
      }));
    if (!changes.length) continue;
    byRule.set(leaf.id, changes);
    sections.add(section!);
  }
  return { byRule, sections };
}

const sectionCount = (count: number) => `${count} ${count === 1 ? 'section' : 'sections'}`;

/** One publication of a pack version joined with what is on file, with what the notices need beside the read's shape. */
export interface PublishedTextEntry {
  coverage: PublishedTextCoverage;
  changes: Map<string, { change: TextChange; fact: AmendmentFact }[]>;
  documents: { fact: DocumentFact; relation: 'in_rulemaking' | 'cites_part' }[];
  /** The latest answered read of each publisher that covers this publication. */
  answered: { code?: ReadFact; register?: ReadFact };
}

function codeEntry(
  pack: RulePackVersion,
  entry: RulePackPublishedAs,
  publication: Extract<RulePackPublishedAs['publication'], { kind: 'code' }>,
  facts: PublishedFacts,
  now: string,
  timeZone: string,
): PublishedTextEntry {
  const { title, part, editionDate } = publication;
  const ofPart = (read: ReadFact) =>
    read.values.interface === 'code_versions'
      ? read.values.following.parts.filter((item) => item.codeTitle === String(title) && item.part === part)
      : [];
  const state = readState(facts.reads, (read) => ofPart(read).some((item) => item.after <= editionDate));
  const amendments = facts.amendments.filter(
    ({ values }) =>
      values.codeTitle === String(title) &&
      values.part === part &&
      values.unit === 'section' &&
      (values.effectiveOn > editionDate || values.issuedOn > editionDate),
  );
  const { byRule, sections } = quotedChanges(pack, entry, amendments, { edition: editionDate });
  const head = `Published text: ${partName(title, part)}, edition of ${publishedDay(editionDate)}.`;
  const laterFloor = !state.last
    ? facts.reads.flatMap(ofPart).sort((a, b) => a.after.localeCompare(b.after))[0]
    : undefined;
  const read = laterFloor
    ? `The publisher is read for changes after ${publishedDay(laterFloor.after)}, later than the edition this pack quotes; changes before that day are not on file.`
    : readSentence(
        state,
        {
          name: 'the publisher',
          lists: sections.size
            ? `changes after that edition to ${sectionCount(sections.size)} this pack quotes, marked below`
            : 'no change after that edition to a section this pack quotes',
          unknown: 'that text has changed since',
        },
        now,
        timeZone,
      );
  return {
    coverage: {
      sourceId: entry.sourceId,
      publication,
      lines: [`${head} ${read}`],
      changedSections: sections.size,
      documents: [],
      follow: { code: followedPart(title, part, editionDate) },
    },
    changes: byRule,
    documents: [],
    answered: state.lastAnswered ? { code: state.lastAnswered } : {},
  };
}

function rulemakingEntry(
  pack: RulePackVersion,
  entry: RulePackPublishedAs,
  publication: Extract<RulePackPublishedAs['publication'], { kind: 'rulemaking' }>,
  facts: PublishedFacts,
  now: string,
  timeZone: string,
): PublishedTextEntry {
  const { quotedDocument, proposes, regulationIdNumbers, docketId } = publication;
  const register = readState(
    facts.reads,
    (read) =>
      read.values.interface === 'register_documents' &&
      (read.values.following.regulationIdNumbers.some((number) => regulationIdNumbers.includes(number)) ||
        read.values.following.docketIds.includes(docketId)),
  );
  const byNumber = new Map<string, { fact: DocumentFact; relation: 'in_rulemaking' | 'cites_part' }>();
  for (const fact of facts.documents) {
    const relation = documentRelation(fact.values, publication);
    if (!relation || fact.values.documentNumber === quotedDocument.number) continue;
    if (fact.values.publishedOn < quotedDocument.publishedOn) continue;
    const held = byNumber.get(fact.values.documentNumber);
    if (!held || held.fact.receivedAt <= fact.receivedAt) byNumber.set(fact.values.documentNumber, { fact, relation });
  }
  const documents = [...byNumber.values()].sort(
    (a, b) =>
      b.fact.values.publishedOn.localeCompare(a.fact.values.publishedOn) ||
      b.fact.values.documentNumber.localeCompare(a.fact.values.documentNumber),
  );
  const lines = [
    `Published text: a proposed rule, Federal Register document ${quotedDocument.number} of ${publishedDay(quotedDocument.publishedOn)} (RIN ${regulationIdNumbers.join(', ')}, docket ${docketId}). ${readSentence(
      register,
      {
        name: 'the Federal Register',
        lists: documents.length
          ? `${documents.length} later ${documents.length === 1 ? 'document' : 'documents'} for this rulemaking, below`
          : 'no later document in this rulemaking',
        unknown: 'a later document has been published in this rulemaking',
      },
      now,
      timeZone,
    )}`,
  ];
  let changes = new Map<string, { change: TextChange; fact: AmendmentFact }[]>();
  let sections = new Set<string>();
  let code: ReadState = {};
  if (proposes) {
    const { title, part } = proposes;
    code = readState(
      facts.reads,
      (read) =>
        read.values.interface === 'code_versions' &&
        read.values.following.parts.some(
          (item) => item.codeTitle === String(title) && item.part === part && item.after <= quotedDocument.publishedOn,
        ),
    );
    const amendments = facts.amendments.filter(
      ({ values }) => values.codeTitle === String(title) && values.part === part && values.unit === 'section',
    );
    ({ byRule: changes, sections } = quotedChanges(pack, entry, amendments, {
      proposalOf: quotedDocument.publishedOn,
    }));
    lines.push(
      readSentence(
        code,
        {
          name: 'the Code of Federal Regulations',
          lists: sections.size
            ? `${sectionCount(sections.size)} of ${partName(title, part)} that this pack quotes from the proposal, marked below`
            : `no section of ${partName(title, part)} that this pack quotes from the proposal`,
          unknown: `it holds ${partName(title, part)}`,
        },
        now,
        timeZone,
      ),
    );
  }
  const identifiers = [...regulationIdNumbers.map((number) => `RIN:${number}`), `DOCKET:${docketId}`];
  const proposed = proposes ? [followedPart(proposes.title, proposes.part, quotedDocument.publishedOn)] : [];
  return {
    coverage: {
      sourceId: entry.sourceId,
      publication,
      lines,
      changedSections: sections.size,
      documents: documents.map(({ fact: { values } }): PublishedDocumentLine => ({
        documentNumber: values.documentNumber,
        documentType: values.documentType,
        publishedOn: values.publishedOn,
        line: documentLine(values),
        readAt: values.readAt,
        ...(values.documentType === 'rule' ? { notice: ruleDocumentSentence(values, publication) } : {}),
      })),
      follow: {
        register: [...identifiers, ...proposed].join(';'),
        ...(proposed.length ? { code: proposed.join(';') } : {}),
      },
    },
    changes,
    documents,
    answered: {
      ...(code.lastAnswered ? { code: code.lastAnswered } : {}),
      ...(register.lastAnswered ? { register: register.lastAnswered } : {}),
    },
  };
}

/** Each publication a pack version states, joined with what is on file about the organization. */
export function publishedTextEntries(
  pack: RulePackVersion,
  publishedAs: readonly RulePackPublishedAs[],
  facts: PublishedFacts,
  now: string,
  timeZone: string,
): PublishedTextEntry[] {
  return publishedAs.map((entry) =>
    entry.publication.kind === 'code'
      ? codeEntry(pack, entry, entry.publication, facts, now, timeZone)
      : rulemakingEntry(pack, entry, entry.publication, facts, now, timeZone),
  );
}

/** The --publications value each adapter takes to follow every publication of these entries, entries joined once. */
export function followSettings(entries: readonly Pick<PublishedTextEntry, 'coverage'>[]): {
  code?: string;
  register?: string;
} {
  const joined = (key: 'code' | 'register') => {
    const values = [...new Set(entries.flatMap(({ coverage }) => coverage.follow[key]?.split(';') ?? []))];
    return values.length ? { [key]: values.join(';') } : {};
  };
  return { ...joined('code'), ...joined('register') };
}
