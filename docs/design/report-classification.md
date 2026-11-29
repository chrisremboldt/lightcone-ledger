# Classifying safety reports, and an organization's own questions on the report form

Status: built, as this note says except where "Where the build departs from the design" at the end says otherwise. The browser spec `tests/browser/report-classification.spec.ts` is written and not yet run. Code: `packages/contracts/src/report-form.ts` (the form's body, its rules, what both forms and a classification send), `packages/domain/src/report-classification.ts` (the form in force, answers, classifying, the counts), `apps/api/src/safety-report-submission.ts` and `report-routes.ts` (the routes), migration `0099_report_classification.sql`, `packages/cli/src/safety-files.ts` (the form from a file), and in the web app `SmsReportForm.tsx`, `ReportQuestions.tsx`, `SafetyReportSubmission.tsx` and `SafetyReportCountsPage.tsx`. Tests: `tests/integration/report-classification.integration.test.ts`, `tests/unit/report-form.test.ts`, `tests/unit/outbox.test.ts`. Builds on report submission (`report-submission.md`), the safety record envelope (`packages/domain/src/sms-envelope.ts`), risk levels (`risk-levels.md`, the model for something an organization brings and a person adopts), entry without a connection (`offline-entry.md`), reports (`reports.md`), notices (`notices.md`), a program owner's view (`program-owner-view.md`) and the lock order (`lock-order.md`). Paths are relative to the checkout.

## The gap

A safety report holds what the reporter wrote, when it happened and where. Two things a person who handles reports cannot do:

- **Say what a report is about.** There is no way to mark a report as a lost link, a battery, airspace or fatigue, so nobody can see that reports of one kind are rising.
- **Ask the organization's own questions.** The form is fixed. An operation that wants every report to say the phase of flight has nowhere to ask.

Both touch protected reporting. This note first lists what Ledger promises about a report today, then says for each new thing which promise it could weaken and why it does not, and then settles the design.

Decided before this note: a person classifies, nothing classifies a report automatically, and no language model is called. Classifications are a closed list the organization controls, never free-text tags. Ledger ships no list and names no taxonomy.

## What is promised today

These are the promises of `report-submission.md`, each in one sentence, in that note's order. The numbers are used in the rest of this note.

1. People in the organization who are not cleared to read reports, administrators included, do not learn what a report says or who sent it.
2. People cleared to read reports do not learn who sent a report that was sent without a name, beyond what the reporter wrote in it.
3. Anyone reading the journal, an export or the request log learns neither who sent a report nor what it says.
4. A database administrator can read what a report says, and cannot learn who sent a report sent without a name: no row a submission writes holds the person's id, name, address or browser.
5. Someone who finds a receipt code learns only whether that report is received or closed.
6. Someone who finds a reporting link learns nothing already reported; they can only send a report.
7. A signed-in person is used for two things only, in memory: which organization the report goes to and, when they ask, their name in the protected content. Every statement of the transaction runs as the reporting channel.
8. What a signed-in person typed and has not sent stays in the page's memory, never in browser storage. What they sent waits on the device only until Ledger has it, and is then deleted from the device.
9. A link's token is in the fragment or a request body, never in a path. The link's page needs no sign-in and keeps nothing on the device.
10. A revoked, an expired and an unknown link get one answer.
11. The journal event and the command record of a submission hold the record's shape and a salted digest of its content, never its text.
12. A device's idempotency key is kept under the reporting channel with a digest of the key and the report together, and no time.
13. The link's id is not kept on the report.
14. Rate limits count per link, never per address or per person.
15. The request log of the report page and of every submission route keeps the method, path, status and duration, and no address, port or user agent.
16. What a report says is read only with `sms:report:read`, and each reading is retained. That a report was received, its date title and its status are read with `sms:read`.
17. A safety records export holds a report's register entry and each version's salted digest, never its content. A records production never includes safety reports. A packet holds a report only when a hazard cites it, by id, version and salted digest.
18. No notice carries a report's title or content (`notices.md`), no report page shows a report's content (`reports.md`), and a program owner's document does not say that a report exists (`program-owner-view.md`).

## What each new thing could weaken, and why it does not

| New thing | Promise it could weaken | Why it does not |
| --- | --- | --- |
| A classification on a report | 1: "fatigue" on a report is a short statement of what the report says | It is kept in a table of its own whose content the API's database role cannot select, and it leaves the database only through a function that checks `sms:report:read` and retains the reading, as a report's content does. |
| | 3 and 11: the command that classifies is a journal event | The event and the command record hold the report's id, the sequence number and a salted digest. They hold no classification id. |
| | 16: a report's page would show it | It is shown only in the answer that discloses the report's content, to the same reader, with a retained reading of its own. The register lists a report without it. |
| | 17: an export of the report | A safety records export holds nothing of a classification, and its format is unchanged: a classification's commitment is its journal event, which carries the salted digest. A records production and a program owner's document read nothing of it. |
| | 2 and 4: who sent the report | A classification is recorded by the person who handles the report, under their own name. It says nothing about the sender, and nothing a submission writes changes. |
| Counts by classification | 1: in a small operation a count of one is what one report says, and the register already tells everyone with `sms:read` on which day each report was received | Counts are read only with `sms:report:read`. To everyone else the part is named as not theirs to read. A floor was weighed and refused: see "Who may read the counts". |
| | 16: a count is a reading of restricted content that names no report | Each reading of the counts is retained, with the reader and the period. |
| | 17 and 18: a count would travel in an export, a notice, a summary or a program owner's document | None of them reads the counts. There is no download and no command-line or MCP read of them. Tests check each. |
| The organization's questions, shown on the form | 6: the link's page must now read the questions, so someone who finds a link learns the questions' words | This is the one thing the page shows that it does not show today, and the person who adopts the form signs a statement saying so. The page learns nothing else: no organization name, no link label, no classification, nothing reported. |
| | 9 and 15: reading the questions is a new request with the token | The token is in the request body. The route is logged like the submission routes, without address or user agent, and keeps no row. |
| | 10: the read could tell a revoked link from an unknown one | It gives the submission's own 404 for all three. |
| | 7 and 15: a signed-in person's device asking for the questions just before a report is stored would be a line in the request log with their address, next to the report's time | The web app reads the questions once, when the person signs in, for every person, whether or not they ever report. Opening the form sends no request, as today. |
| Answers to the questions | 1, 3, 11: an answer is content | Answers are part of the report's protected body, under the same salted digest. The journal, the command record and every export hold what they hold today. |
| | 2 and 4: a question can identify ("Your role", "Which aircraft") and an operation of three has one of each | Every question is optional, on both forms, and no question can be made required. The form says who reads the answers. An answer is "what the reporter wrote in it", which promise 2 already excepts. The form editor and the signed adoption say that a question about a role, a base or an aircraft narrows who sent a report. |
| | 8: answers waiting on a device | They wait inside the same entry as the report, under the same rules, and are deleted with it. The link's page keeps nothing, as today. |
| | 12: the key's digest | The digest is of the key and the whole report, answers included, as today. |
| | 13: recording which version of the form was answered | The version of the form is kept inside the protected body. A form belongs to the organization, never to a link, so it narrows nothing. |

## Where the list and the questions live

Two places were weighed.

- **A section of a pack file**, as an audit's question list is. A pack file is data, pinned by a digest and adopted by a person. But pack files are read from one folder when the API and the workers start (`pack-files.md`): changing a list would mean a new file in the folder and a restart of both, by whoever runs the deployment, who need not be anyone cleared for safety records. The registry is one for the whole deployment, so on a Ledger shared by several organizations each one's list and questions would be in a catalogue the others read. A list could not be changed by hand on a screen at all. And a classification list is not about a rule: it has nothing to adopt beside it.
- **A safety record of a kind of its own, drafted and adopted by signature** (chosen). This is what the risk matrix is: the organization's own structured body, in its own words, with versions, a body digest, a draft a person or a file opens, and an adoption that a named person signs. Everything the list needs exists for the matrix: history, the register, the signed content, drafting from a file (`pnpm ledger safety draft`), the safety records export.

So there is one new kind of safety record, **the report form** (`report_form`, schema `sms.report-form.1`). Its confidentiality is ordinary: the list and the questions are the organization's configuration, not a report. `sms:configure` drafts and revises it, as it does the matrix. A new signed decision, `report-form.adopt`, by a person with `sms:adopt`, puts a version in force; the form in force is the version the latest such decision names, read as `adoptedMatrix` reads the matrix. One record holds both the list and the questions, so there is one thing in force and one signature that covers what the form asks.

The signature is worth its cost here. The questions are shown to anyone who opens a reporting link, and a badly chosen question can identify a reporter. A named person with the authority to adopt signs the exact words, and the content they sign states: "People who open a reporting link will see these questions. Every question is optional."

### The body

- `classifications`: up to 60. Each has an `id` (lowercase letters, digits and `_`, up to 40 characters, the organization's own), a `label` (up to 80), an optional `meaning` (up to 300) and optionally `retired: true`.
- `questions`: up to 8. Each has an `id`, a `label` (up to 200), an optional `help` (up to 300), a `kind` and optionally `retired: true`. A `choice` question has 2 to 12 choices, each an `id` and a `label` (up to 80), and a choice may be retired. A `text` question takes up to 500 characters. There is no `required`.
- A form has at least one classification or one question.

Eight questions is the bound because the form is filled on a phone, at the end of a flight, by someone who was not asked to. The largest request a submission route takes (`SAFETY_REPORT_BODY_LIMIT`) rises from 32 to 64 KiB so that the longest report with the longest answers fits.

### Versions and retiring

Every revision is a version of the record with its body digest, and an adoption pins the record, the version number and the digest. A version can be adopted only if it lists every id the form in force lists: classifications, questions and choices. An id is never removed and never reused; it is retired. A retired classification is no longer offered to the person classifying, a retired question or choice is no longer shown on the form. Reports keep what they have, and the counts go on naming a retired classification, marked "no longer offered". A label may be reworded in a later version; the id is what is counted, and the counts show the label of the form in force.

### By file as well as by hand

`pnpm ledger safety template report-form` prints an example, `safety check report-form <file>` says what drafting would open, `safety draft report-form <file>` opens or revises the draft (a service may, with `sms:configure`), and `safety adopt report-form <id>` is a person's, signed, like `safety adopt matrix`. On the screen the form is edited under Safety reports, beside the reporting links.

## What the two forms read

The link's page today sends nothing until the reporter sends a report, and shows nothing about the organization: not its name. To show the questions it must read them.

- **Through a link:** `POST /v1/safety-report-links/form`, with the token in the body. It answers `{ questions, questionsDigest }` and nothing else: the questions offered now, each with its id, label, help, kind and choices, and the SHA-256 of that list. With no form in force, or a form with no questions, it answers an empty list. An unknown, expired or revoked link gets the submission's own 404. It is one of the routes that take no sign-in and whose log line keeps no address or user agent; it runs under the same bound of four at once; it does not count against the link's hour and writes no row. It reads the form inside the organization's scope as the reporting channel, with the ordinary reads, so no new function reads across organizations. The deployment guide adds the path to those a proxy should not log.
- **Signed in:** `GET /v1/safety-reports/form`, for any person of the organization, with the same answer. The web app asks for it once after sign-in, beside `/v1/me`, and keeps it in the page's memory. It is never asked for when the form is opened.
- **The people who classify and who edit the form** read the form in force whole, with its classifications, and the organization's report form records: `GET /v1/sms/report-form`, with `sms:read`. The form is configuration, so this is an ordinary read.

What someone who finds a link can now learn that they could not: the words of the organization's questions, and, without leaving a report, that the link is in use. The second they could already learn by sending a report. The first is why the questions are signed for.

The reporter does not choose a classification, on either form. Offering the list would show the organization's own taxonomy on a public page, and counts mean something only when the same few people apply the list the same way. An organization that wants the reporter's own view asks it as a question; the answer is protected content and is not counted.

## Answers: stored with the restricted part

A submission may carry `answers`, at most one per question, each a choice's id or a text, and the `questionsDigest` it was shown. Ledger finds the adopted version of the form whose questions have that digest. Any version that was ever adopted is taken, not only the one in force, so a report written on a phone before the form changed is not refused days later. A digest no adopted version has, a question or choice the version does not offer, or a text that is too long, is refused in plain words.

`sms.report.1` is changed in place. Its body gains:

```text
form:    { recordId, versionNumber, bodyDigest }
answers: [ { questionId, question, choice: { id, label } }  |  { questionId, question, text } ]
```

The question's words and the chosen label are copied into the report, so the report reads the same after the form is revised. The body is in `sms_restricted_record_versions` under the salted digest, with the narrative. Nothing outside it changes: the register entry, the journal event, the command record and the receipt are what they are today, and none says whether a report has answers. A person cleared to read reports who records one received on paper may enter answers the same way.

Answers are not counted. Counting a closed answer by month has the small-number problem of the next section and would be read under the same rule; it is left for a later change.

## Classifying: an append-only record by a person

A classification is a record of its own, never a version of the report. The report is not touched: not its content, revision, status or stream.

- **Who:** a person (never a service) holding `sms:report:read` and `sms:write`, which is what recording a received report needs today.
- **What:** `POST /v1/sms/records/{id}/classifications` with one to five classification ids offered by the form in force, an optional note of up to 500 characters, and `expectedSequence`: how many classification records the person was shown. If another was recorded meanwhile the command conflicts, as every decision that pins its basis does.
- **Changing it** is another record. A later record may name none, which withdraws the classification; the first must name at least one. The latest record is the report's classification; all of them are its history.
- **Stored** in `safety_report_classifications`, append-only: the journal event's id, the report, the sequence, whether it names any classification, a random salt, the content (the form version it was chosen from, the ids, the note), its canonical text and salted digest, the person and the time. The API's database role may insert a row and select every column but the salt, the content and the canonical text.
- **Journal:** one event `sms.report.classify` on a stream of its own, `sms-report-classification:<report id>`, whose payload is the report's id, the sequence and the salted digest. A stream of its own keeps a classification out of the report's basis, so it cannot conflict with a person closing the report.
- **Read** only through `ledger_report_classifications(report id)`, a security-definer function written like `ledger_disclose_sms_record_content`: it checks the organization, that the caller is an active person holding `sms:report:read`, inserts one `sms_restricted_disclosures` row per classification record shown, and returns them. `GET /v1/sms/records/{id}/content` calls it and adds the history to its answer, so a report's page shows what it is classified as exactly where it shows what it says.

That a report has been classified, by whom and when, is not protected: it says nothing of the content. What it was classified as is.

## Who may read the counts

Counts of reports by classification and month are the purpose. The question is who reads them. Two rules were weighed: only people who may read reports, or everyone with a floor below which a count is not shown.

Take Example Ridge Survey with three pilots, Avery Example, Blake Example and Casey Example, where Avery handles safety reports and all three read safety records. The Safety reports screen already shows each of them, with `sms:read`, one line per report: "Safety report recorded 2026-03-14", received. In a year the operation receives perhaps eight reports.

- **Exact counts for everyone.** March shows "Fatigue: 1". The register shows one report in March, recorded on the 14th. Everyone now knows what that report is about. Casey was the only pilot on the two long days before it. The others conclude that Casey reported fatigue, or that someone reported Casey. Either way a reporter has been pointed at by a number, and promise 1 is broken without a word of the report being shown.
- **A floor of 5.** No month ever reaches five reports of one kind, so every row of every month reads "fewer than 5". The people the floor was meant to inform learn nothing. Over the whole year one row may reach it: "Lost link: 5", the rest "fewer than 5". The register says there were eight reports, so three reports are spread over the other rows, which is close to saying what they were when the list is short.
- **A floor leaks when it is crossed.** On 2 June the year's row reads "Lost link: fewer than 5". A report is recorded on 3 June, which the register shows. On 4 June the row reads "Lost link: 5". The report of 3 June is about a lost link. Because the register shows everyone each report as it arrives, any count that moves when a report arrives says what that report was about, whatever the floor.
- **A floor measures the wrong thing.** A floor protects a person when many people could stand behind a number. Here at most three can, however large the number: five fatigue reports in an operation of three pilots are five reports by three people. No N makes that safe, and an N large enough to mean something would hide every number an operation of this size will ever have.

Closing these holes for a larger organization would take a floor, hiding further rows so that totals cannot be subtracted, showing only periods that have ended, and a floor on the number of people who could have reported, which Ledger does not know. That is a statistics product, and its failure is a reporter identified.

**Decided: the counts are read only with `sms:report:read`.** The people who read them can already read every report, so a small number tells them nothing new. Everyone else is told the part is not theirs to read, never a zero. How a rise reaches the rest of the organization is what it is today for a report's content: a person cleared to read reports decides what to say, by raising a hazard from the reports, recording a safety assurance record, or issuing a document, in their own words and under their own name.

## Where the counts appear, and where they never do

- **Reports, "Safety reports by classification"** (`/reports/safety-reports/{first month}/{last month}`), through `GET /v1/reports/safety-reports`. For each month, in the organization's time zone, by when the report was received: the number of reports under each classification by its latest record, the number not classified, and the number of reports. A report with two classifications counts under both, and the page says so. Received, not occurred, because every report has a time received and only some say when it happened.
- The numbers come from `ledger_safety_report_counts`, a security-definer function that checks an active person holding `sms:report:read` and inserts one row in `safety_report_count_reads`: who, when, and the months read. A service is refused. A person without the capability gets `403 capability_required`; the Reports index lists the page for them as not theirs to read.
- **The Safety home** gains one part. For a person who reads reports: how many reports are not classified yet, with a link to the page. For everyone else: `{ readable: false, capability: 'sms:report:read' }`, shown as not theirs to read. The home does not carry the counts by classification, so opening it is not a reading of them.
- The page has no download. It prints, with a first line that says the counts are of confidential safety reports and are for people cleared to read them.

Never: the summary of a period (it is the page people print and pass on, and it is open to people who cannot read reports), findings by month, the two reports of a month, a safety records export, a records production, any packet, any notice by email or webhook, the daily or weekly digest, a program owner's document, the command-line client and the MCP server. No new notice is written by anything in this change.

## The offline queue on a phone

Only the signed-in form waits on a device (`offline-entry.md`); the link's page still needs a connection and keeps nothing.

- The questions are in the page's memory from sign-in, so the form shows them without a connection. They are not kept in storage, and the service worker keeps no answer from the API, as today.
- An entry is the exact bytes to send: the report with its `answers` and `questionsDigest`. Its draft, kept so a refused entry can be corrected, holds the answers and the questions as they were shown.
- Every attempt sends the same bytes with the same key. The key's digest covers the answers, so the same key with other answers is refused as a different report.
- The stored format stays `format: 1`: an entry gains two optional fields, and an entry written before this change is still a whole report.
- When Ledger has the report, its content, answers included, is deleted from the device first, as today. The list of waiting entries says nothing of an entry's answers.
- A form changed while an entry waited does not refuse it: the version it was written against was adopted once.

A device never carries a classification, the list of classifications or a count.

## The migration

One file, `0099_report_classification.sql`:

1. `sms_records_kind_check` restated with `report_form` added.
2. `decisions_target` restated as the latest migration leaves it (0096, which added `action.check`), with `report-form.adopt` added.
3. `safety_report_classifications`, as above: a foreign key to the report's `sms_records` row and to the journal event, a check that the canonical text and digest match the content, `UNIQUE(tenant_id, record_id, sequence)`, row-level security by organization written like the tables beside it, the `ledger_forbid_history_mutation` trigger, and column grants that leave out the salt, the content and the canonical text.
4. `sms_restricted_disclosures` gains `classification_id`, and its check becomes "exactly one of an attachment, a record version or a classification".
5. `safety_report_count_reads`: id, organization, person, capability, first and last month, time. Row-level security, append-only, insert only through the function.
6. `ledger_report_classifications(text)` and `ledger_safety_report_counts(date, date, text)`, security definer, revoked from public and granted to the API's role.

No existing row changes. A database made before this change is migrated in place; a report recorded before it has no answers and no classification.

## Locks

- **Classifying:** 0 caller → 2 the idempotency key → 6 the report's `sms_records` row `FOR SHARE` (it must exist and be a report) → 6 the stream `sms-report-classification:<report id>` → the new row. Two people classifying at once are settled by the stream head and the unique sequence; the second conflicts.
- **Drafting, revising and adopting the form** take what a risk matrix takes.
- **Submitting** is unchanged. It reads the adopted form without a lock before it writes.
- **Reading the form, the classifications and the counts** take no lock beyond the caller's.

## The tests that prove nothing restricted leaks

Integration tests, in `tests/integration/report-classification.integration.test.ts` unless another file is named. Each uses a classification, an answer text and a note with words that appear nowhere else.

1. **No row names the sender.** The existing test of `safety-report-submission.integration.test.ts` that submits as a fresh person and searches every table for their id and name is run with a form in force and every question answered, signed in and through a link.
2. **What a submission writes outside the protected body is unchanged.** With answers, the journal event's payload and the command record have exactly the keys they have without, and neither holds an answer's text, a choice's id or the questions' digest.
3. **The API's database role cannot read the content.** As `ledger_app`, selecting the content, salt or canonical text of `safety_report_classifications` is refused, as it is for `sms_restricted_record_versions`; updating or deleting a row is refused for every role.
4. **Classifying writes its content in one place.** The rows written by the command, in every table but `safety_report_classifications`, hold neither the classification id nor the note.
5. **Every read route, without the capability.** A person holding every capability except `sms:report:read` asks every GET route of the OpenAPI document. No answer holds the answer text, the note, or the report's classification. `GET /v1/reports/safety-reports` is 403 `capability_required`; the Safety home part is `{ readable: false, capability: 'sms:report:read' }` and holds no number.
6. **The counts are read by a person cleared, and the reading is kept.** The counts are right for: none, one, two classifications on one report, a changed classification, a withdrawn one, a retired one, and a report received in another month. Each reading adds one `safety_report_count_reads` row. A service credential holding `sms:report:read` is refused.
7. **A reading of a report's classification is kept.** Reading the content adds one disclosure row per classification record shown.
8. **Exports.** A safety records export of the report and of the period, with its reading copy, and a production of records, every file unpacked: none holds the answer text, the note or a classification id beside the report. The export keeps the format name and the sections it had, and holds no classification's digest. A flight, finding and decision packet are not built by this test: see the departures.
9. **Notices.** Adopting a form, submitting with answers and classifying write no notice; no row of `notices` and no webhook body holds any of the distinctive words.
10. **A program owner's document** made after all of the above holds nothing but the keys its contract lists (the existing test of `program-view.integration.test.ts`, with a form, answers and classifications on file).
11. **Reports.** The summary of the period, findings by month, indicators and the two reports of the month hold no count by classification and none of the distinctive words (`reports.integration.test.ts`).
12. **The link's read.** The answer has exactly the keys `questions` and `questionsDigest`, and holds no organization name, link label or classification. A revoked, an expired and an unknown token get the submission's 404, byte for byte. The read changes no row in any table, the link's hourly count included.
13. **The key.** The same key with the same report and answers is `safety_report_already_received`; with one answer changed it is `idempotency_conflict`.
14. **Another organization** reads none of it: its reader's counts are its own, and the definer functions return nothing for a report of another organization.
15. **A receipt code** still answers only `received` or `closed`.

Unit tests: `requestLogLine` keeps no address or user agent for the new unauthenticated path; the outbox keeps and sends an entry with answers, and an entry written before the change; the service worker's `keeps` still keeps nothing under `/v1/`; the command-line client and the MCP server offer no command or tool that reads the counts; the form's rules (bounds, ids never dropped, no `required`).

Browser spec, `tests/browser/report-classification.spec.ts`: draft and adopt a form; answer its questions signed in and through a link; opening the signed-in form sends no request; classify, change and withdraw; the counts page for a person cleared; the same address and the Safety home part for a person who is not, named as not theirs to read.

## Considered and left out

- **A floor for a large organization**, as a setting. Argued above. It can be added beside the rule here without changing it.
- **The reports under a classification, listed.** A person cleared to read reports will want to open "Lost link: 3" and see the three. That is a read of restricted content for several reports at once and needs its own retained reading. Left for a later change; today the person opens each report.
- **Counts of answers.**
- **A notice that a report waits to be classified.** The Safety home says it to the people it concerns.
- **A classification suggested by the reporter**, and a question that must be answered. Refused above.
- **Encrypting what waits on a device.** Unchanged from `offline-entry.md`.

## What the build touches

The migration; `packages/contracts/src/sms.ts` (the report form's body, the report body's answers, the adoption decision) and `safety-report-submission.ts`; a new domain module for the form, the classifications and the counts, with changes to `sms-envelope.ts`, `sms-decisions.ts`, `sms-reads.ts` and `safety-report-submission.ts`; five routes; the form's editor, both report forms, the classification panel on a report's page, the counts page and the Safety home part in the web app; the outbox; four command-line commands; the tests above; `docs/guides/bring-your-safety-records.md`, the deployment guide's list of paths, `report-submission.md`, `offline-entry.md`, `reports.md` and the README. The OpenAPI document and the typed client are generated again. The Safety home's answer gains a part. The recorded scenes that open the Safety home (`hazard`, `documents`, `lostlink`, `wind`) need not be recorded again for it: a recording made before has no such part, and the home shows none. No scene opens the signed-in report form, the Safety reports screen, a report's content or the Reports section, so no request a scene sends changes. The one new read after sign-in, `GET /v1/safety-reports/form`, is not made by the demonstration build, and a replay asked for a read it has no recording of answers 404, which the app takes as a form with no questions.

## Where the build departs from the design

- **The safety records export is unchanged.** The design had it list each classification record's time, person and salted digest, with the content withheld. The export lists no journal events, and its verifier refuses a withheld item that no exported version or attachment declares, so listing them would be a new format name. Instead the export says nothing of a classification, which discloses less: a classification's commitment is its `sms.report.classify` journal event, on its own stream, with the salted digest. A classification is outside the report's history by design, and classifying does not make a report "active" in a period export.
- **Test 8 is in three files.** The safety records export (one record, a period, with its reading copy) and a production of records are in `report-classification.integration.test.ts`. The finding packet is in `journal-checkpoints.integration.test.ts`, where a deployment signs checkpoints: a hazard promoted from the finding is linked to the report, a second hazard is raised from the report, and the packet, a safety export of that hazard, the journal proof of each, and what `GET /v1/journal` and `/v1/journal/checkpoints` answer are searched byte for byte. The flight evidence bundle and the decision packet are in `decision-packets.integration.test.ts`: a hazard raised from the report affects the flight they are of.
- **What those searches found.** No packet, proof or checkpoint holds an answer or a classification's note, and none puts a classification beside a report. A finding packet and a decision packet hold nothing of the form and do not carry the report. A flight evidence bundle is of the whole organization's journal up to its cut, so it carries what the journal holds: the report's opening (the record's shape and its salted digest), the origin of the hazard that cites it (id, version, salted digest), the classification's entry (the report's id, the sequence and a salted digest), and **the entry that drafted the report form, with the form's own words**, as it carries the body of every ordinary safety record. The form is the organization's configuration, ordinary by this note's decision, and its questions are shown to anyone who opens a reporting link; the bundle holds nothing that says which report is classified as what. Keeping the form's words out of the journal would mean making the form a restricted record, which this note decided against; it is left for the owner to decide.
- **Tests 1, 10 and 11 are in `report-classification.integration.test.ts`**, not in the files of the tests they repeat: that file has the organization with a form in force, answers and classifications, and the others build theirs from fixtures that hold no person who may adopt.
- **A fifth read**, `GET /v1/sms/report-form`, above.
- **An id starts with a lowercase letter**, as every other id of the safety records' own lists does.
- **The Safety home's part says whether a list is in force** (`listInForce`), so the home says nothing about classifying to an organization that has no classifications.
- **A classification's idempotency key** is kept as every keyed route keeps one: the key and a digest of the key and the request together. The row holds no classification id and no note (test 4). The digest is not salted, so someone who reads the database, where the content itself is, could test a guess against it; nothing the API serves holds it.
- **The web app does not ask for the counts for a person who may not read them.** It knows what the person holds, and tells them the page is not theirs to read. The API still answers 403 to anyone who asks.
- **A person recording a report received on paper** sends the answers in the adopted version's own words with that version's id, number and digest, and Ledger checks each against it, rather than sending choice ids for Ledger to resolve: `sms.record.open` carries the report's body as it is stored.
- **The larger body, 64 KiB, applies to all four routes that record no person**, the receipt check and the link's read among them.
