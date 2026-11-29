# An audit run from a list of questions

Status: built. Code: `packages/contracts/src/question-lists.ts` (a list as a pack declares it), `packages/contracts/src/sms-assurance.ts` (the list a record carries, the answers, what stands before a signature), `packages/standard-packs/src/pack-files.ts` and `pack-builder.ts` (loading and building), `packages/domain/src/question-lists.ts` (the lists an organization has, and what a record may do with its list). Worked example: `examples/audit-question-list/`. Tests: `tests/unit/audit-question-list.test.ts`, `tests/integration/audit-question-list.integration.test.ts`. Builds on [Safety assurance records](assurance-records.md), [Pack files](pack-files.md) and [Record types a pack declares](declared-record-types.md).

## The gap

An audit recorded what it covered, what it looked at in one field of free text, its findings and its actions. An audit is usually run from a list of questions, and the list matters afterwards: what was asked, what was not looked at, and which question each finding came from. That lived in a separate document, if anywhere.

## Where a list lives: a section of a pack file

A pack file gains an optional section, `questionLists`, beside `recordTypes`. Two places were weighed.

- **A section of a pack file** (chosen). A list travels with the rules and record types it asks about, in the file an organization already writes for its own procedures. It needs no code and no new kind of record. The pack version carries each list with its digest and the pack's digest binds them, so an adoption pins the exact words, as it pins a declared record type. An organization has a list once it has adopted the pack, and not before.
- **A controlled document of a kind of its own.** A list would be drafted, reviewed, signed and revised like a procedure, which suits how some organizations keep one. But a controlled document's content is text or a file, and a list has to be data: ids a finding can name, sections, questions an answer attaches to. That would be a second structured body beside the document's, with its own editor, and two ways for an organization to bring its own material in. The organization that wants its list under document control keeps the procedure that contains it as a controlled document, as it does today, and declares the questions in its pack.

A pack may declare question lists and no rules, as it may declare record types and no rules. An absent section does not enter the pack's digest, so no existing pack's digest moves.

## A list

A list has an `id` under its pack's id (`<pack id>.<name>`), a `version`, a `title`, optionally a `description`, and `sections` in reading order. A section has an id, a title and its questions. A question has an id a person reads and types (`Q7`, `3.2`), unique in the list, its words, and optionally `reference`: the passage of the organization's own manual or procedure it asks about. A list holds up to 400 questions.

**Written by hand or brought in from a file.** In a pack description (`pack.yaml`) a list is written in full under `questionLists`, or kept as a YAML or JSON file of its own in the pack's folder and named: `questionLists: [{ file: operations-audit.yaml }]`. `pnpm pack:build` reads it, checks it and prints each section with its questions; `pnpm pack:check` does the same for a built file.

**Versions.** Each list states its own version, as a declared record type does. Any change, even to a word, is a new version of the list: two versions of one pack may both declare the same list and version only with the same content, and loading refuses a folder where they differ. Nothing else is compared between versions. A later version may add, remove, reword and renumber questions freely, because no record depends on the later version: a record holds its own copy.

## A record keeps the list it was run from

An audit (`audit`) or an evaluation of the safety program (`program_evaluation`) may be opened from a list; the other types are not run from one, and a body of another type that carries a list is refused. The record's body then holds `questionList`: the list's id, version and digest, the pack version it came from, and every section and question copied word for word, each question with the auditor's `answer` and `note`.

- **Copied, not pointed at.** Declared record types settled this for records: what is on file is never rewritten, and a record must be readable after its pack has a newer version, is no longer adopted, or its file is gone. A record that named only an id and a version would need the pack to stay loaded for ever. So the questions' ids and words are copied into the record when the list is chosen, and the record stands by itself.
- **Checked against the digest.** When a list is first chosen, Ledger takes the digest of the copy without its answers and notes and checks that it is the digest of a list the organization's adopted packs declare. A word changed, a question left out or one added is refused. On every later version of the record the same digest is taken again, and the list's id, version, digest and pack must be the ones the record already has: only the answers and notes are the auditor's. A record run from a list never loses it and never moves to another list or version; an audit from a newer version is a record of its own.
- **A list may be added once.** A record opened without a list can be given one in a later version, while it has none. An audit without a list is exactly what it was: nothing about it changes, and its tests are unchanged.

## Answers

An answer is one of four stored values, shown in plain words:

| Stored | On the screen |
| --- | --- |
| `nothing_found` | Looked at, nothing found |
| `something_found` | Looked at, something found |
| `not_looked_at` | Not looked at |
| `does_not_apply` | Does not apply here |

They are the auditor's own, recorded in the version a person saved and bound by the signature of the person who signs it. They are not results of Ledger's and use none of the words a rule's result uses; no rule reads them, and nothing counts them into a score.

**Saved part way.** A draft may leave questions unanswered. **Before a signature** every question has an answer, and a question answered "something found" has a finding that names it (`questionId` on the finding): until then the signing read says what is missing and the record cannot be signed (`assuranceSigningProblems`, used by the page and by the domain). "Not looked at" is an answer, so a signed record always says, for each question, which of the four it was. A finding may still be written from no question at all.

## What was not looked at

The questions answered "not looked at" are listed as a section of their own, after every question with its answer: on the record's page, on the signing screen and so on the page a person prints from either. That is the point of keeping the list: a signed audit says what it did not cover.

## Two audits from the same list

The page of a record run from a list shows, when the organization has other records run from a list of the same id and performed no later, a section that sets one of them beside it: for each question of this record, the answer last time and this time. Only records of the same list id are offered. Questions are matched by id, so a comparison across two versions of a list shows "not asked" for a question the earlier version lacked; whether a reworded question still asks the same thing is for the reader, who can open the earlier record and read its words.

## From a file, the command line and an agent

A safety assurance file names the list and gives the answers (`questionList: { id, version }`, `answers: [{ question, answer, note }]`), and a finding names its question (`question: Q3`). The client copies the list from `GET /v1/sms/question-lists`, which lists what the organization's adopted packs declare, so a file never retypes the questions. `safety check` says how many questions are answered and how many are not looked at. Signing stays a person's.

## An export

The safety export carries a record's body as it is, so it carries the list, the answers and the question a finding came from with no change to its format.

## Not done

- A report across audits (how often each question found something) is not built; the comparison is between two records.
- No migration was needed: the list and its answers are in the record's body, and a pack version is kept whole by its adoption.
