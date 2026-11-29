# Telling an organization that the published text a rule quotes has changed

Status: built. Migration 0097. Contracts: `packages/contracts/src/observations/published-text-v1.ts` (the three observation types) and `published-text.ts` (where a pack is published, and the coverage read's fields). Adapters: `packages/adapters/src/published-code-amendments.ts`, `published-register-documents.ts` and `published-text.ts`; the shared poll's read record in `source-transports.ts`. Emulators: `apps/emulators/src/published-text.ts`, with recordings under `apps/emulators/recordings/published-code-2026-11-29` and `published-register-2026-11-29`. Domain: `packages/domain/src/published-text.ts` (the join and every sentence), `published-text-notices.ts` (the notices) and `rule-pack-registry.ts` (`publishedAs`). Tests: `tests/unit/published-text.test.ts`, `tests/integration/published-text.integration.test.ts`, `apps/adapter-host/tests/published-text.integration.test.ts`, `packages/adapters/tests/published-code-amendments.test.ts`, `published-register-documents.test.ts` and `read-attempts.test.ts`, `packages/standard-packs/tests/closed-types.test.ts`. What was checked against the live services is in [the deployment guide](../guides/deploy.md#how-far-each-adapter-has-been-checked).

The two public interfaces are described as they answered on 2026-11-29. The note was written and reviewed before the build; where the build departed from it, the note was changed to say what was built, and the last section lists the departures.

A rule pack keeps the text it quotes exactly as it was published on a stated day, pinned by byte span and SHA-256. That is the point of a pack, and it is also why nothing in Ledger notices when the published text changes afterwards. This feature reads the publisher and says so: the published words of a section a rule quotes changed after the day the pack quotes, or a new document was published in the rulemaking a pack quotes. A person then reads the new words. `pnpm pack:compare` ([pack-compare.md](pack-compare.md)) is the tool for that reading once they have the text.

## What it never does

- It changes no evaluation and queues none. No shipped rule reads the observation types below, and a pack that tries to is refused (see "What is recorded").
- It opens no finding, about a flight or anything else.
- It never says a pack is wrong, out of date or superseded, and never says a rule still applies or no longer applies. It says what the publisher's interface says: a section has a version dated after the edition, a section was removed, a document of a stated type was published.
- It reads dates, identifiers and the publisher's own labels. It interprets no text and calls no language model. The words "final rule" appear on a screen only inside quotation marks, as the publisher's own action line.

## What the two interfaces answer

Excerpts from plain GET requests made without an account or a key on 2026-11-29. They decide several things below, so they are kept here.

**The Code of Federal Regulations** (`www.ecfr.gov`, `/api/versioner/v1`). `GET /api/versioner/v1/versions/title-14.json?part=107` answered 176 entries and a summary:

```json
{"date":"2025-11-03","amendment_date":"2025-11-03","issue_date":"2025-11-03","identifier":"107.5",
 "name":"§ 107.5   [Reserved]","part":"107","substantive":true,"removed":false,"subpart":"A","title":"14","type":"section"}
```

```json
"meta":{"title":"14","part":"107","result_count":"176","latest_amendment_date":"2025-11-03","latest_issue_date":"2025-11-03"}
```

- An entry is one version of one section or appendix. It carries three dates, the section's number and heading, `substantive` and `removed`. **It names no amending document**: no Federal Register citation, no document number, no address.
- 39 of the 165 section entries have `substantive: false`. Each seen carries an old `amendment_date` and a recent `issue_date` (for example amended 2021-04-21, issued 2025-04-09): the publisher issued the section again without changing its content.
- `removed: true` appears only on the part's appendices. § 107.5, which a rule published on 2025-09-03 emptied with effect from 2025-11-03, is **not** marked removed: it has a new version whose heading is `§ 107.5 [Reserved]`.
- A part the Code does not hold answers `{"content_versions":[],"meta":{"title":"14","part":"108","result_count":"0"}}` with status 200. That is how proposed Part 108 reads today.
- `GET /api/versioner/v1/full/2025-11-03/title-14.xml?part=107&section=107.5` answers the section as of that day, and names the address a person reads it at (`/on/_SUBSTITUTE_DATE_/title-14/section-107.5`). It answers 406 unless the request allows a compressed response. The reader's pages themselves turn an automated client away; they are links for a person, never something the adapter reads.

**The Federal Register** (`www.federalregister.gov`, `/api/v1`). `GET /api/v1/documents/2025-14992.json` is the notice the Part 108 pack quotes:

```json
"type":"Proposed Rule","action":"Notice of proposed rulemaking (NPRM)","publication_date":"2025-08-07",
"docket_ids":["Docket No. FAA-2025-1908","Notice No. 25-07"],"regulation_id_numbers":["1652-AA80","2120-AL82"]
```

`GET /api/v1/documents.json?conditions[regulation_id_number]=2120-AL82` and the same search by `conditions[docket_id]=FAA-2025-1908` each answered the same four documents: the notice, and three later ones, all of `type` `Proposed Rule`:

| Published | `action`, as published | `docket_ids`, as published |
| --- | --- | --- |
| 2025-09-29 | `Notice of proposed rulemaking (NPRM); Denial of extension of comment period.` | `Docket No. FAA-2025-1908` |
| 2026-01-28 | `Notice of proposed rulemaking; reopening of comment period.` | `Docket No. FAA-FAA-2025-1908` |
| 2026-02-10 | `Notice of proposed rulemaking (NPRM); Reopening of comment period; Denial of extension.` | `Docket No. FAA-2025-1908` |

- A docket id is free text with a prefix, and one of the four is misprinted. The regulation identifier number (RIN) `2120-AL82` is on all four; the second RIN is on two.
- `action` is free text: the same kind of document is worded three ways above.
- `type` is one of a few fixed values. But **`Rule` does not mean a final rule.** The search for `Rule` documents citing 14 CFR Part 107 published since 2025-06-01 answered four: one whose action is `Final rule.` (published 2025-09-03, `effective_on` 2025-11-03: the amendment of § 107.5 above), two whose action is `Notification of availability.` and one `Notification of enforcement policy.`
- A document's full record holds fields that change by themselves (`page_views`). A search may name the fields it wants (`fields[]=`), and then each result holds only those.

## 1. How a pack says where its text is published

**Decided: a table of "published as" registered beside the pack, outside its digest.** `RulePackRegistration` gains `publishedAs`, by version number, as it has `origins`. No pack version changes, no pinned digest moves, and no organization adopts anything to be followed.

```ts
publishedAs: {
  2: [{
    sourceId: 'govinfo.cfr.2026.title14.vol2.part107',
    publication: { kind: 'code', title: 14, part: '107', editionDate: '2026-01-01' },
  }],
}
```

```ts
publishedAs: {
  3: [{
    sourceId: 'govinfo.fr.2025-14992',
    publication: {
      kind: 'rulemaking',
      regulationIdNumbers: ['2120-AL82'],
      docketId: 'FAA-2025-1908',
      quotedDocument: { number: '2025-14992', publishedOn: '2025-08-07' },
      proposes: { title: 14, part: '108' },
    },
  }],
}
```

- Each entry names a retained source the version's rules quote (`leaf.source.document.sourceId`) and says what that source is an edition of. A version may have several entries, one per source.
- **The section each rule quotes is the rule's `section`**, which Part 107 version 2 and Part 108 version 3 already carry inside their digests (`107.51`, `108.40`). An entry may add `sections`, a map from rule id to section number, for a version that declares no sections: Part 107 version 1, and Part 108 versions 1 and 2. Each pack's own package makes that map from the references it writes (`published-as.ts` beside `sections.ts`), so nothing is typed twice.
- The registry verifies the table when the pack registers and refuses the registration otherwise: the source id is one the version's rules quote; every rule quoting it has a section, its own or the map's; a `code` section number begins with the part and a dot; dates are calendar dates.
- A test holds the table to what each pack already states in code: the edition date equals `PART107_EDITION_DATE`, and each rule's reference cites the section the table gives it. The reference strings are a pack package's own convention, so reading them belongs in that package and nowhere in core.
- `GET /v1/rule-packs/{packId}/versions/{version}` returns `publishedAs` beside `pack`, not inside it. `pnpm pack:list <pack>` prints it.
- A pack with no entry is not followed, and no screen says anything about its text. That is every waiver and procedure, and every pack file: a pack file's sources are an operator's procedure or a waiver, kinds no publisher follows. The pack file format gains nothing now. When a pack file can quote a regulation, `publishedAs` is added to it as a top-level field outside the digest, as `written` is outside a rule's.

Considered and not taken:

- **A new version of each built-in pack carrying the citation.** It would put the citation under the digest an adoption pins. But the citation changes nothing a rule checks, every organization would have to adopt the new version to be told about amendments, and an organization that did not would be exactly the one left unaware. A correction to a citation would be a further version and a further adoption.
- **Deriving it from what the pack holds.** The source id says the year, title, volume and part, not the date the edition is revised as of. The edition date and the section are inside each rule's `reference` (`14 CFR 107.51(b) (edition of 2026-01-01)`), a sentence written for a reader. Core code would have to parse one pack's sentence convention, and a second pack with another convention would break it silently.

What being outside the digest costs: the table can change between releases without any adoption recording it. It can change what a screen shows about a pack's text. It cannot change a rule, a result or a finding.

## 2. What is recorded, and about whom

### One source per organization

**Decided: the adapters run as every adapter does, one process for one organization's source, submitting through the public API with that organization's credential.** An amendment is recorded as an observation about the organization, in its own journal, citing original bytes kept in its own storage.

The other way was weighed: one read for the whole deployment, fanned out to the organizations that adopted the pack. An amendment is the same fact for all of them, and one read is cheaper than many. It was not taken because of what it needs:

- A writer that acts for every organization. Today tenant and principal come from authentication, and nothing but an organization's own credential writes its inputs. A deployment-wide reader would be the first exception.
- Or a table of publisher facts that belongs to no organization, read by all. The fact would then be outside each organization's journal, so outside its evidence cuts, exports and signed checkpoints, and "what was this organization told, and when" would have no record of its own.
- A lookup of which organizations adopted which pack, across tenants, by a process that is not any of them.

What it saves is small: each organization's process asks a public service for a few short answers four times a day. An organization that runs Ledger for itself, which is the common case, sees no difference at all. If a deployment with many organizations later wants one reader, that is a change to the process that runs adapters (one read, submitted under several credentials), and nothing recorded changes.

### Two adapters

The two publishers are two services on two hosts, so they are two adapters, each run by `pnpm adapter:run` with its own `--service-url`.

| Adapter id | Reads | Produces |
| --- | --- | --- |
| `published-code-amendments` | `GET /api/versioner/v1/versions/title-{title}.json?part={part}`, once per part followed | `published-text.amendment@1`, `published-text.read@1` |
| `published-register-documents` | `GET /api/v1/documents.json` with `fields[]` naming exactly the fields read, once per search (below), every page | `published-text.document@1`, `published-text.read@1` |

Both are public: `serviceCredential: 'none'`, so the only thing sent besides the request is the client name `ledger-adapter-host`. Default poll: 21,600 seconds (four reads a day; the Code is updated once a day). Fidelity `captured_source_replay`, like the weather adapters.

**What to follow is a setting, `--publications` (`ADAPTER_PUBLICATIONS`)**, entries separated by semicolons:

- `14CFR107@2026-01-01`: a part of the Code, and the day after which its versions are recorded.
- `RIN:2120-AL82` and `DOCKET:FAA-2025-1908`: a rulemaking.

Both adapters take the same setting and each reads what it can: the Code adapter reads the parts and passes over a rulemaking; the Federal Register adapter reads the rulemakings, and for each part the documents of the type Rule that cite it. A value that gives an adapter nothing to read stops it with a usage error.

An adapter reads its source and its configuration, never Ledger's records; that stays true. So that nobody composes the setting by hand, `pnpm ledger coverage` prints the exact value for each adapter, for each pack the organization has adopted, from its `publishedAs` (the coverage read's `follow`). A setting that leaves a pack out cannot pass for "no change": the screen says no read of that publication is on file (section 6).

The day in a `code` entry is a floor for what is recorded, not the comparison a person sees. The coverage read compares each recorded version with the edition date of the pack version adopted. A floor later than that edition is treated as not covering it.

### `published-text.amendment@1`

One version of one section, as the Code's interface lists it. Timing: event. Subject: the organization (by its Ledger id, which the process reads from `GET /v1/me`).

| Field | From | |
| --- | --- | --- |
| `codeTitle`, `part` | `title`, `part` | `"14"`, `"107"`: text, since every number in an observation is named with its unit |
| `unit` | `type` | `section` or `appendix` |
| `identifier` | `identifier` | `"107.51"` |
| `heading` | `name`, runs of spaces made one | `"§ 107.5 [Reserved]"` |
| `effectiveOn` | `amendment_date` | a calendar date |
| `issuedOn` | `issue_date` | a calendar date |
| `removed` | `removed` | |
| `readAt` | built from the entry | `https://www.ecfr.gov/on/{effectiveOn}/title-{codeTitle}/section-{identifier}`, for a person; absent for an appendix |

`occurredAt` is `effectiveOn` at 00:00 UTC. The date itself is the fact; screens print `effectiveOn` and `issuedOn` as the publisher wrote them and never move them through a time zone.

- **Which entries.** An entry is recorded when `substantive` or `removed` is true and `amendment_date` or `issue_date` is after the floor. An entry with `substantive: false` is the publisher issuing the same content again; recording those would have told every Part 107 adopter in April 2025 that 39 sections changed when none did. This is the publisher's flag, read as given, and the adapter's limitations say so.
- **Every section of the part, not only those a rule quotes.** The adapter does not know what the pack quotes, and should not: a later pack version may quote a section an earlier one did not, and the record is already there. The join with rules is made when coverage is read.
- **Original bytes.** The answer is cut into its entries (`split`), and each entry recorded is one message: the retained original is that entry's exact bytes. The whole answer is not kept. It changes whenever any section of the part does, and an observation must cite the same bytes every time it is read (below).
- **Read twice.** Intake keeps one observation per source event, returns the first receipt when the same event arrives with the same content, and refuses it with 409 when the content differs. The content includes the retained original's id. So the same amendment read on another day must give the same bytes and the same observation: it does, because the entry's bytes do not change when other entries are added. `sourceEventId` is `{codeTitle} CFR {identifier} {effectiveOn} {issuedOn}` followed by the first 16 hex digits of the entry's SHA-256, so an entry the publisher later corrects is a second record, not a conflict. The coverage read shows one line per section and effective date, the one received last.

No address of an amending document is recorded, because the interface gives none. Pairing an amendment with a Federal Register document would be a guess by date, and none is made: an amendment's line gives the section, the date and the Code's own address for the section as of that date, and nothing more.

### `published-text.document@1`

One document the Federal Register published. Timing: event, `occurredAt` its publication date at 00:00 UTC. Subject: the organization.

| Field | From |
| --- | --- |
| `documentNumber` | `document_number` |
| `documentType` | `type`, by exact match: `Rule` → `rule`, `Proposed Rule` → `proposed_rule`, `Notice` → `notice`, `Presidential Document` → `presidential_document`, anything else → `other` |
| `sourceType` | `type`, as published |
| `action` | `action`, as published, at most 500 characters; absent when the publisher gives none |
| `title` | `title`, at most 500 characters |
| `publishedOn`, `effectiveOn` | `publication_date`, `effective_on` (often null) |
| `regulationIdNumbers`, `docketIds` | as published, misprints included |
| `parts` | `cfr_references`, as `{ codeTitle, part }` |
| `correctionOf` | `correction_of`, when set |
| `readAt` | `html_url` |
| `follows` | which configured entries the document itself matches: `RIN:…` for a RIN it lists, `DOCKET:…` for a docket id one of its `docket_ids` contains (compared without regard to case or to which dash was printed), `14CFR108` for a part it cites when it is of the type Rule and published on or after that part's day |

Three kinds of search are made each poll, and a document is recorded once whichever finds it (the result's bytes are the same in each, since each names the same `fields[]`):

1. `conditions[regulation_id_number]=…` for each RIN configured.
2. `conditions[docket_id]=…` for each docket configured.
3. `conditions[cfr][title]=…&conditions[cfr][part]=…&conditions[type][]=RULE&conditions[publication_date][gte]=…` for each part configured, from its floor. The value `pnpm ledger coverage` prints for this adapter names only the part a rulemaking proposes, never a part already in the Code: see the departures.

A document a search returns that itself carries nothing followed is not recorded and is logged as not read.

`follows` is computed from the document's own fields and the configuration, not from which search answered, so the observation is the same however it was found. `sourceEventId` is the document number with the same 16 digits of the result's digest.

### `published-text.read@1`

One attempt to read a publisher. Timing: event, `occurredAt` when the attempt ended. Subject: the organization.

| Field | |
| --- | --- |
| `interface` | `code_versions` or `register_documents` |
| `following` | what the adapter reads of its configuration: `parts` with their floors, `regulationIdNumbers`, `docketIds` |
| `outcome` | `answered`: every request of the poll answered and could be read. `failed`: one did not |
| `reason` | for `failed`, what the transport says, at most 300 characters: `the service answered 503`, a timeout, an answer that could not be read |

This is new for adapters. Today a failed poll is a line in the process's log (`poll_failed_retrying`) and nothing in Ledger. Two changes to the shared poll (`ServicePoll`) make it a record:

- A poll may read several addresses (`moreUrls`: one per part, one per search). Every one is read before anything is handed over, so it has answered only when every one did.
- An adapter may ask for read records (`readAttempts`). After each poll the transport then hands over one more message, written by the process itself: a small JSON document (`application/vnd.ledger.read-attempt+json`) with the time, the outcome and the reason. The adapter translates it into `published-text.read@1`. It is handed over after everything the poll read, and the loop submits in order, so **a read recorded as answered means every amendment or document that answer held was submitted before it**. Section 4 relies on that.

A failed read has no bytes from the publisher. The retained original of a read record is the process's own statement of the attempt, and the observation's limitations say that. To keep a broken service from filling the journal, a read is recorded when its outcome differs from the last one recorded, and otherwise at most once an hour.

Nothing an existing adapter records or logs changed: without `moreUrls` and `readAttempts` the poll does what it did, and the existing adapters' tests pass unchanged. The new tests of the poll are in a file of their own.

### No rule reads them

These three types say what a publisher did, not what the organization did. An observation type definition gains `readByRules: false` (outside the structure digest, like its wording), and `checkedRuleProblem` refuses a rule whose read, or whose designated population, names such a type. `pnpm pack:build` and the loading of a pack file refuse it first, before anything is said of the type's fields. So no pack, built in or from a file, can turn an amendment into a result or a finding. Such a type is not offered where a person picks a type for a control, and is not listed in a pack template. Each type's `mayNotInfer` says: that a rule quoting the section is wrong or no longer applies; which paragraph changed; that a removed section moved anywhere; that a `rule` document is a final rule; and that the absence of an amendment or a document means none was published (only a read says the publisher was asked).

## 3. Whether this needs a migration

The facts need none: they are observations, and the coverage read finds them as observations about the organization.

**The notice needs one, 0097**, because of two things migration 0090 fixed:

- `notices.kind` has `CHECK(kind IN ('assigned','due','overdue','acknowledgement','digest'))`. Telling the people who adopt packs that a text changed is none of those. Writing it as `assigned` would send words that are false, and a person who turned assignment emails off would lose this too.
- `notice_settings` has one boolean column per kind a person can turn off.

`0097_published_text_notices.sql` holds exactly: the check on `notices.kind` replaced by one that adds `published_text`; and `notice_settings.published_text boolean NOT NULL DEFAULT true`. No table, no new policy, no change to a queue. A database made before it migrates in place.

No new lock: the notice is written by the periodic pass, which already reads without locks and inserts into `notices` and `notice_deliveries` under its schedule lease (`lock-order.md`, group 8).

## 4. Where a person sees it, in exact words

Every sentence is made in one place, `packages/domain/src/published-text.ts`, and carried by the coverage read, so the Rules screen, `pnpm ledger coverage` and the MCP `coverage` tool say the same words. A date the publisher gives is printed as a date (`16 March 2026`) and never moved through a time zone. A read's time is printed in the organization's time zone as the notices print a time (`28 November 2026, 06:02 MST`). The days in 2027 and the amendments of March 2026 below are invented for the examples; nothing of the kind has been published.

### The coverage read

`GET /v1/organization/coverage/adoptions/{adoptionId}` gains optional fields. The Rules screen still sends no other request, so the demonstration's recorded answers stay valid (they lack the fields, and the screen then shows nothing).

- `publishedText`: one entry per `publishedAs` entry of the adopted version: the `publication`, its `lines` (the sentences below), `changedSections`, for a rulemaking its `documents`, and `follow`, the `--publications` value each adapter takes.
- On each rule, `textChanges`: the recorded versions of the rule's section, one per effective date, newest first, each with its `sentence` and the publisher's `readAt`.
- On each section, `withChangedText`: how many of its rules have such a line.

### A pack that quotes the Code

Under "Coverage by rule", before the counts, one line. Exactly one of:

- Read, nothing after the edition for a quoted section:
  > Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher was last read on 28 November 2026, 06:02 MST and lists no change after that edition to a section this pack quotes.
- Read, something recorded:
  > Published text: 14 CFR Part 107, edition of 1 January 2026. The publisher was last read on 28 November 2026, 06:02 MST and lists changes after that edition to 2 sections this pack quotes, marked below.
- No read on file that covers this edition:
  > Published text: 14 CFR Part 107, edition of 1 January 2026. No read of the publisher is on file, so nothing here says whether that text has changed since.

Beside each rule whose section has a recorded version, under its title, one line per effective date:

- A version, not removed:
  > The published text of § 107.51 was amended on 16 March 2026, after the edition this pack quotes. [Read § 107.51 as of that day]
- The same, when the publisher's heading for the section is not the heading the pack's section carries (compared after making runs of spaces one and dropping the full stop the publisher ends a heading with):
  > The published text of § 107.9 was amended on 16 March 2026, after the edition this pack quotes. The publisher now heads it “§ 107.9 [Reserved]”. [Read § 107.9 as of that day]
- `removed: true`:
  > § 107.36 was removed from the published text on 16 March 2026, after the edition this pack quotes. The publisher’s interface does not say whether its words moved to another section.
- Dated on or before the edition but issued after it:
  > A change to the published text of § 107.51, dated 15 December 2025, was issued on 9 February 2026, after the edition this pack quotes. [Read § 107.51 as of that day]

The link is the observation's `readAt`: the Code's own address for the section as of that date. Nothing else is linked: no Federal Register document is shown beside an amendment, because neither interface says which document made it. A section folds open when one of its rules has such a line, as does the list of rules counting nothing yet, and the section's count line gains "N with changed text", so a line is never inside a closed fold.

What happens in each case:

| The publisher lists | On the screen | Notice |
| --- | --- | --- |
| A version of a section no rule of the adopted version quotes | Nothing. It is recorded | None |
| A version of a section a rule quotes | The line beside each rule quoting that section | One |
| A section a rule quotes, removed | The removal line | One |
| A section emptied and headed `[Reserved]` | The amended line with the publisher's heading | One |
| A section given a new number | The interface shows the old number removed or reserved and a new number no rule quotes: the line for the old number, nothing for the new | One |
| The same content issued again (`substantive: false`) | Nothing. It is not recorded | None |

Only the section is known. A rule that quotes § 107.51(b) gets the line when only paragraph (a) changed; the line says "§ 107.51" and not the paragraph, and that is the reading it asks a person to do.

### The notice

Kind `published_text`. Recipients: every active person who holds `pack:adopt`, by email if they have an address and have not turned the kind off, and the organization's webhook. Written by the periodic pass (`writeDatedNotices` calls `writePublishedTextNotices`), every 15 minutes, from observations on file and the adoptions that stand, in shadow or active mode.

- **One per amendment**, where an amendment is one part, one effective date and one issue date, as the publisher dates it: a rule that changes six quoted sections on one day is one notice naming six sections, not six. Key: `published-text.amended:{title}:{part}:{effectiveOn}:{issuedOn}`.
- **Only once the read that found it is on file.** The pass writes a notice for an amendment only when an answered `published-text.read` that covers the publication was received at or after every version the amendment holds. The sections of one amendment arrive as separate observations over a few seconds; without this, a pass in the middle would name three of six sections and the key would keep the other three out for good.
- **Only for sections a rule quotes.**

The subject of the email, after the organization's name: `The published text of 14 CFR Part 107 changed on 16 March 2026`. The sentence, the same for a person and for the organization's list:

> The published text of 14 CFR § 107.51 and § 107.65 was amended on 16 March 2026, and § 107.36 was removed from it that day, after the edition “Part 107 checks (14 CFR as of 2026-01-01)” version 2 quotes (1 January 2026).

The email then gives the Code's address for each section as of that day (`Read it at the publisher: …`), and:

> Ledger evaluated nothing again and opened no finding because of this. A person reads the published text and decides what it means for the pack. `pnpm pack:compare` reports what each of the pack’s quotations did in a new text.

and the link to the pack's coverage (`/rules/coverage/{packId}`). The webhook body carries the event `published-text.amended` and `publishedText`: the title, part, edition date, sections, dates and addresses.

An amendment already on file the first time the publisher is read gets its notice like any other: the organization has not been told.

## 5. A proposed rule

### How the pack names its rulemaking

By the `rulemaking` entry in section 1: the regulation identifier numbers, the docket, the document quoted with its publication date, and the part it proposes. The RIN is the identity. It is on every document of the rulemaking so far, where the docket appears in two spellings. The docket is searched as well, because a search costs one request and a document that misprints its RIN would otherwise be missed.

### What cannot be missed

Four independent reads, any one of which is enough:

1. Documents carrying the RIN.
2. Documents carrying the docket.
3. Documents of the type Rule citing the proposed part (14 CFR Part 108), whatever RIN or docket they print.
4. The Code itself: the part's version list, which answers no entries today. The Part 108 pack's `follow.code` is `14CFR108@2025-08-07`, so the day the Code holds § 108.40, a `published-text.amendment` is recorded for it like any other section.

The first three say a document was published, on its publication day. The fourth says the text is in the Code, and comes when the Code holds it. A deployment that runs only one of the two adapters still gets one of them, and the pack's lines say which publisher has no read on file.

### What cannot be wrong

**The document's type is read from the `type` field by exact match, and from nothing else.** Not from `action`, not from the title. A reopening of the comment period has `type` `Proposed Rule`; it is recorded as `proposed_rule` and nothing Ledger writes calls it anything more. Two such documents exist in this rulemaking already, with their actions worded differently, which is why the action is never parsed. A test rewrites a reopening's action line to begin "Final rule" and shows it is still a proposed rule.

And `Rule` is not called a final rule either, because the publisher uses that type for notifications too. Ledger's own words stop at the type; the publisher's action line follows in quotation marks. Tests strip the quotations from every sentence and subject Ledger writes about a document and find no "final rule" left.

On the pack's coverage, two lines for a pack that quotes a proposal, one for each publisher:

> Published text: a proposed rule, Federal Register document 2025-14992 of 7 August 2025 (RIN 2120-AL82, docket FAA-2025-1908). The Federal Register was last read on 28 November 2026, 06:04 MST and lists 4 later documents for this rulemaking, below.

> The Code of Federal Regulations was last read on 28 November 2026, 06:02 MST and lists no section of 14 CFR Part 108 that this pack quotes from the proposal.

followed by every later document, newest first, each linked to the publisher's address for it:

> 10 February 2026 · Proposed Rule · “Notice of proposed rulemaking (NPRM); Reopening of comment period; Denial of extension.”

A document with `documentType` `rule` is also raised above the list, in a notice-toned block titled "A document of the publisher’s type Rule was published":

> On 14 May 2027 the Federal Register published a document of type Rule in this rulemaking. Its action line reads “Final rule.” It states an effective date of 13 July 2027. This pack quotes the proposal of 7 August 2025.

(The effective-date sentence only when the document gives `effective_on`; "It gives no action line." when it gives none; "It is published as a correction of document N." when it names one.) A document of the type Rule that carries neither the RIN nor the docket and was found only because it cites the proposed part is said to be that and no more:

> On 1 June 2027 the Federal Register published a document of type Rule that cites 14 CFR Part 108, the part this rulemaking proposes. Its action line reads “Notification of availability.” This pack quotes the proposal of 7 August 2025.

Beside each rule, when the Code holds its section:

> § 108.40 is now published in the Code of Federal Regulations, with text dated 13 July 2027. This pack quotes the proposal of 7 August 2025, not that text. [Read § 108.40 as of that day]

Nothing else changes. The pack stays the pack that quotes the proposal, its rules keep running in the mode the organization adopted them in, and the next pack version, quoting the final text, is a person's work.

### Notices for a rulemaking

Same kind, same recipients, one per document: key `published-text.document:{documentNumber}`, held like an amendment's until an answered read of the Federal Register is on file after it. The subject says which rulemaking, by its RIN and the pack's title, and the publisher's type; the email gives the document's address.

- A document of type `rule` is always notified, including one already published when the Federal Register is first read. Subject: `A document of type Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))`.
  > The Federal Register published a document of type Rule on 14 May 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Final rule.”
- A document of another type is notified only when it was published on or after the day of the organization's first answered read of that rulemaking. Subject: `A document of type Proposed Rule was published in rulemaking RIN 2120-AL82 (…)`.
  > The Federal Register published a document of type Proposed Rule on 20 January 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Notice of proposed rulemaking; reopening of comment period.”
  The three later documents that exist today are history: they are listed on the screen and would otherwise be three emails on the first day.
- The Code holding a section of the proposed part: key `published-text.in-code:{title}:{part}:{effectiveOn}:{issuedOn}`. Subject: `14 CFR Part 108 is now published in the Code of Federal Regulations (rulemaking RIN 2120-AL82, Part 108 NPRM checks (shadow only))`.
  > 14 CFR Part 108 is now published in the Code of Federal Regulations, with text dated 13 July 2027. “Part 108 NPRM checks (shadow only)” version 3 quotes the proposal of 7 August 2025.

## 6. Failure and silence

Every sentence above that says what a publisher lists carries the time of the read it rests on in the same sentence, and there is no state in which a line is shown without one (`readSentence`):

- No read on file covering the publication: "No read of the publisher is on file, so nothing here says whether that text has changed since." This is also what a deployment without the adapter shows, and what a `--publications` value that leaves the pack out shows.
- The latest read failed:
  > The publisher did not answer: the last read, on 29 November 2026, 06:02 MST, failed (the service answered 503). It last answered on 28 November 2026, 06:02 MST and then listed no change after that edition to a section this pack quotes.
- The latest read failed and none ever answered:
  > The publisher has been asked and has not answered: the last read, on 29 November 2026, 06:02 MST, failed (the service answered 503). Nothing here says whether that text has changed since.
- The latest read on file is more than 48 hours old (the process stopped, or cannot reach Ledger):
  > The publisher has not been read since 26 November 2026, 06:02 MST. It then listed no change after that edition to a section this pack quotes.

For a pack that quotes a proposal, the Federal Register and the Code each have their own sentence, with "the Federal Register" and "the Code of Federal Regulations" in place of "the publisher".

A read "covers" a `code` publication when its `following` names the title and part with a floor on or before the pack's edition date, and a `rulemaking` when it names one of its RINs or its docket (for the Code's side of a rulemaking, the proposed part with a floor on or before the quoted document's day). A floor later than the edition is said plainly: "The publisher is read for changes after 1 June 2026, later than the edition this pack quotes; changes before that day are not on file."

A notice is sent only for a change, so no notice implies "no change". The adapter's own failure is not notified to the people who adopt packs: it is on the screen they read coverage on, and in the process's log and metrics for whoever runs it.

## 7. What was built, and where

- **Contracts.** The three types and `readByRules` (`observations/published-text-v1.ts`, `registry.ts`); `RulePackPublishedAsSchema`, the coverage fields and the 48-hour figure (`published-text.ts`); the version response's `publishedAs` (`rule-packs.ts`); the notice kind and choice (`notices.ts`). The vocabulary test's list and pinned structure digests gained three entries; none moved.
- **Packs.** `publishedAs` on a registration with its verification (`rule-pack-registry.ts`); the refusal of a closed type (`checked-rules.ts`, and first in `standard-packs/src/pack-files.ts` and `pack-builder.ts`); each built-in pack's `published-as.ts`; `pnpm pack:list <pack>` prints it. No pinned pack digest moved.
- **The shared poll.** `moreUrls`, `readAttempts` and `readAttemptOf` in `source-transports.ts`; in the adapter process `--publications`, `morePaths`, `recordsReads`, `settingsProblem` and the organization's id handed to the binding (`apps/adapter-host/src/runnable.ts`, `options.ts`, `host.ts`).
- **The adapters**, with golden files of versions and documents fetched from the live services on 2026-11-29 and of the read records the process writes.
- **The emulators**, one module, three scenes chosen by `EMULATOR_PUBLISHED_TEXT_SCENE` or by a test: `recorded` (the answers as fetched), `changed` (with invented later versions and documents, each marked invented: a section amended, one removed, one issued again unchanged, sections of Part 108; a reopening, a correction, a Rule document under the RIN and a Rule notification citing Part 108) and `unavailable` (503). Like the real service, the Code's stand-in refuses a request that does not allow a compressed response.
- **Migration 0097**, as section 3.
- **Domain, API, screen and client** as sections 4 to 6 describe. The browser spec `tests/browser/published-text.spec.ts` needs a stack of its own (the emulators' `changed` scene, the Part 108 pack adopted, both adapters run once) and skips with that reason on the seeded stack. No demo scene uses a changed request.

## Departures from the note as reviewed

- **No Rule documents beside an amendment.** The note proposed listing Federal Register documents of the type Rule that cite a part of the Code, and naming one beside an amendment when it stated the same effective date. The reviewer cut it: it guesses at a link the publisher does not state. The Federal Register is searched by part only for the part a rulemaking proposes.
- **The read record carries no dates from the answer.** The note had `latestAmendmentOn` and `latestIssueOn` for a read of one part. A read of several parts has no one value, and the lines never used them.
- **Both adapters take the same `--publications` value** and each reads what it can, where the note had only the Federal Register adapter accept a rulemaking. A person can give both the one value; the value `pnpm ledger coverage` prints for each is still the narrowest.
- **The map of sections for a version without sections is made by the pack's package** from its own references, where the note had it typed out and held to the references by a test.
- **The sentences about a read** end with what the publisher listed at its last answer in every state, where the note's failed and old sentences ended with "what is listed here is as of then". The time is printed as the notices print it, with the zone's short name.
- **A Rule document that only cites the proposed part is notified**, in words that say it cites the part and not that it is of the rulemaking. The note had not said whether it was.
- **A title of the Code is text in an observation** (`codeTitle: "14"`), because the vocabulary names every number with its unit.
- **The closed-type refusal runs before the field-path check** in the builder and the loader, so the refusal is the first thing said and the type's fields are never listed to someone who may not read them.
- **Where the tests are.** The join, the words and the notices are tested as pure functions in `tests/unit`, the organization end to end in `tests/integration`, and the adapter process against the real API in `apps/adapter-host/tests`.

## Left open

- **48 hours** before a read is called old is a round figure against a six-hour poll, so a few missed reads in a row do not change the words and a stopped process does within two days.
- **One process per organization.** A deployment with many organizations runs many processes that ask the same few public addresses four times a day. One reader submitting under several credentials would be a change to the adapter process alone.
- **A pack file cannot say where its text is published**, because a pack file's sources are an operator's procedure or a waiver. When a pack file can quote a regulation, `publishedAs` is a top-level field outside its digest.
