# Bring your safety records

This guide is for an organization that already keeps a safety program: a policy and a manual, a risk matrix, a hazard register with its mitigations, audits and reviews with their findings and actions, and safety reports received by email or on paper. It brings them into Ledger as they are, in the organization's own words and ids, with the command-line client, and gives the same thing as an API request beside each step.

Ledger keeps these records and says what is on file and what is not. It is not a safety management system and does not make anyone conform to a regulation. It never says a risk is acceptable: a named person with the authority accepts it, and Ledger keeps what they saw.

The rule throughout: **the client prepares, a person decides.** A coding agent may write the files, check them and open them as drafts. Assessing a risk, accepting it, adopting a matrix or a document, signing, issuing and closing an action are a person's, sent only with their own credential and their own reason. So is entering a safety report.

`examples/first-operator/safety` holds the files of an invented operator, Example Ridge Survey: its matrix of four bands (the highest one nobody may accept), its policy, its hazard register, an audit, a management review and one report. Every command below runs on them. `tests/integration/safety-records-from-files.integration.test.ts` runs this whole guide through the client's own code; if the guide and the test disagree, the test is right.

## 1. Who does what

| A coding agent, with a service credential | A person, with their own credential |
| --- | --- |
| Write the files from the organization's own documents and spreadsheets | Adopt the matrix and the documents (`sms:adopt`), signing each |
| `pnpm ledger safety check` and `safety draft`: open the matrix, hazards, controls, documents and assurance records as drafts | Assess each hazard (`sms:write`, `decision:write`) |
| `pnpm ledger safety home`: read what is on file and what waits for a person | Accept a risk whose level their authority covers (`risk:accept:low`, `medium` or `high`), signing it |
| Print each decision without `--reason`, for the person to read | Review and issue a document; sign an audit or a review; close an action they own |
| | Enter a safety report received before Ledger (`sms:report:read`) |

**The service credential.** The guide's default credential ([Set up Ledger with a coding agent, step 3](set-up-with-a-coding-agent.md#3-your-own-credential)) cannot draft safety records. If the organization wants its agent to, the administrator issues it with these capabilities, and only these for safety: `sms:read` to read, `sms:write` to open hazards, controls, documents and assurance records, `sms:configure` to open a risk matrix.

```sh
pnpm credential:issue --organization <organization id> --for "Safety records agent" --label "Coding agent on <which computer>" \
  --add service --capability sms:read --capability sms:write --capability sms:configure
```

A service is never given `decision:write`, `sms:adopt` or a `risk:accept` capability. With a service's credential every decision command prints the decision and refuses to send it.

**The people.** The example has three: Avery Example, the administrator; Rowan Example, the safety manager, who may accept low risk; Jordan Example, the accountable executive, who may accept high risk and adopts and signs. The administrator adds them (`pnpm ledger people add ... --reason`, see [step 10 of the agent guide](set-up-with-a-coding-agent.md#10-what-comes-next-and-whose-it-is)), and on a local Ledger issues each a development token on the People screen or with `pnpm ledger people token "<name>" --reason "<why>"`. A capability someone lacks later, such as `risk:accept:high`, is added with `pnpm ledger people set`, prepared by you and sent by the administrator.

## 2. Read what is on file

```sh
pnpm ledger safety home
```

```http
GET /v1/sms/home
```

It says, in the organization's own ids: the risk matrix in force and who may accept each of its levels; the documents in force; who may accept low, medium and high risk and who may adopt; the drafts waiting for a person to adopt or sign; documents to review and to issue; hazards to assess; risks awaiting acceptance and who may accept each, or that nobody may; what is overdue; and the actions of audits and reviews due within 30 days or overdue, by owner. Run it before and after each step below.

## 3. Each file: an example, a check, a draft

```sh
pnpm ledger safety template hazards --out hazards.csv   # an example of the format, in your own ids
pnpm ledger safety check hazards hazards.csv            # what drafting it would open; records nothing
pnpm ledger safety draft hazards hazards.csv            # opens each item as a draft
```

The kinds are `matrix` (YAML or JSON), `hazards` (CSV), `document` (text or Markdown), `assurance` (YAML or JSON) and `report` (text or Markdown). In every file:

- Each record carries the organization's own **id** (`H-001`, `ERS-RM-1`, `ERS-IA-2026-1`). Ledger keeps it with the record, and no two records of one kind carry the same id. **Drafting a file again opens nothing twice**: a record already on file is reported with its Ledger id, and if the file now differs from it, the client says so and still opens nothing; a person revises it on its page.
- A **person** is named by their full name exactly as `pnpm ledger people list` shows it, or by their Ledger id. They must be someone who may read safety records.
- A **date** is a day in the organization's time zone (`2026-03-15`) or a time with its offset (`2026-03-15T09:00:00-07:00`).
- A **severity, likelihood or level** is named by the matrix's id for it or its label (`Now and then`).

Every draft is opened with one API request: `POST /v1/commands` with an `Idempotency-Key` header and an `sms.record.open` command carrying the organization's id as `reference`. The record's shape is in `docs/openapi.json` under `SmsRecordOpenCommand`. Before opening one, the client looks it up:

```http
GET /v1/sms/records?kind=hazard&reference=H-001
```

A second record of a kind under one reference is refused, whoever sends it: `409 reference_in_use`, naming the record that has it.

## 4. The risk matrix

`examples/first-operator/safety/risk-matrix.yaml` is the operator's own matrix: five severities and five likelihoods in its words, and four bands. A matrix has two to six levels, least to most serious, each with the organization's name for it, what it means, and who may accept a risk at that level: `low`, `medium` or `high`, the risk acceptance a person holds on the People screen, a higher one covering the lower, or `not_acceptable`, meaning nobody may. A later level needs at least the authority of the one before it.

```yaml
levels:
  - { id: green, label: Green, meaning: Carry on and review the hazard yearly., acceptance: low }
  - { id: yellow, label: Yellow, meaning: Acceptable when as low as reasonably practicable; written sign-off., acceptance: medium }
  - { id: orange, label: Orange, meaning: Mitigate before the next exposed flight; accepted for 30 days at most., acceptance: high }
  - { id: red, label: Red, meaning: Stop the affected operation., acceptance: not_acceptable }
grid: # one row per likelihood; one band per severity, least to most severe
  not_expected: [green, green, green, green, yellow]
  ...
```

```sh
pnpm ledger safety draft matrix examples/first-operator/safety/risk-matrix.yaml
```

```http
POST /v1/commands
Idempotency-Key: <a new id>

{ "kind": "sms.record.open", "reference": "ERS-RM-1",
  "record": { "kind": "risk_matrix", "schema": "sms.risk-matrix.1", "title": "Example Ridge risk matrix",
              "ownerId": "<Avery's id>", "body": { "name": "...", "severities": [...], "likelihoods": [...],
              "levels": [{ "id": "green", "label": "Green", "meaning": "...", "acceptance": "low" }, ...],
              "cells": [{ "severity": "negligible", "likelihood": "not_expected", "level": "green" }, ...] } } }
```

The draft is in force only once a person who may adopt signs it. The accountable executive reads what they would sign, then signs:

```sh
pnpm ledger safety adopt matrix ERS-RM-1                                    # prints what they would sign
pnpm ledger safety adopt matrix ERS-RM-1 --reason "Our matrix as in the safety manual"
```

The API request is in section 9, Signing.

## 5. Controls

A register's mitigations are sentences. In Ledger each becomes a **control** on its hazard, of the plain control type `control.described-measure`: it states what is done, the control's owner owns it, and it is in effect from its date. Nothing checks it against flights; a person reads it.

```sh
pnpm ledger safety control-types   # every control type, whether it is checked against flights, what a control of it needs
```

```http
GET /v1/sms/control-types
```

A control names its type by id, version and digest; the read gives all three. Other control types, such as an operating limit or a route avoidance area, are checked from flights; a person proposes them on the hazard's page.

## 6. The hazard register

`hazards.csv` has one row per hazard. `pnpm ledger safety template hazards` prints the columns; the ones the draft reads are `id`, `title` (optional), `hazard`, `consequence`, `operation`, `owner`, `raised`, `reviewDue` (the hazard is overdue after it), `controls` (the mitigations, separated by `;`) and `controlsFrom`. The draft opens each hazard, identified and waiting to be assessed, and one plain control per mitigation, with the id `<hazard id>/<n>`:

```sh
pnpm ledger safety draft hazards examples/first-operator/safety/hazards.csv
# 14 in the file: 14 opened, 0 already on file, 0 refused.
```

```http
POST /v1/commands
{ "kind": "sms.record.open", "reference": "H-001",
  "record": { "kind": "hazard", "schema": "sms.hazard.1", "title": "Crewed aircraft along the line", "ownerId": "<Rowan's id>",
              "dueAt": "2027-03-02T07:00:00.000Z",
              "body": { "description": "...", "consequence": "...", "operation": "Line inspection",
                        "source": { "kind": "manual_identification", "reference": "Raised 2025-03-04" } } } }

POST /v1/commands
{ "kind": "sms.record.open", "reference": "H-001/1",
  "record": { "kind": "control", "schema": "sms.control.1", "title": "Traffic receiver on every aircraft", "ownerId": "<Rowan's id>",
              "body": { "hazardId": "<H-001's Ledger id>",
                        "controlType": { "id": "control.described-measure", "version": 1, "digest": "<from the read>" },
                        "parameters": { "measure": "Traffic receiver on every aircraft" },
                        "effectiveFrom": "2025-03-04T07:00:00.000Z" } } }
```

**Assessing** is the safety manager's. The columns `severityBefore`, `likelihoodBefore`, `severityAfter`, `likelihoodAfter` and `newHazards` (`none`, or the new hazards the controls may introduce) hold the register's before and after positions. The assessment cites the matrix in force and every control proposed on the hazard:

```sh
pnpm ledger safety assess examples/first-operator/safety/hazards.csv     # prints each assessment
# Hazard H-001: would record before Catastrophic × Now and then = Orange, a person who may accept high risk may accept it;
#   with 3 controls, Catastrophic × Not expected = Yellow, a person who may accept medium risk may accept it.
# Hazard H-005: not assessed. Give severityBefore and likelihoodBefore.
pnpm ledger safety assess examples/first-operator/safety/hazards.csv --reason "As on our register"
```

`--hazard H-001` assesses only that row. A hazard already assessed so on the matrix in force is not assessed again. Ledger computes the level from the matrix; the request names positions only:

```http
POST /v1/commands
{ "kind": "decision.record", "subject": { "kind": "sms", "id": "<H-001's id>" },
  "expectedRevision": <record.revision>, "expectedDependencyBasis": "<basis.dependencyBasis>",
  "decision": { "kind": "risk.assess", "note": "As on our register",
                "matrix": { "recordId": "<matrix id>", "versionNumber": 1 },
                "initial": { "severity": "catastrophic", "likelihood": "now_and_then" },
                "controls": [{ "recordId": "<H-001/1's id>", "versionNumber": 1 }, ...],
                "residual": { "severity": "catastrophic", "likelihood": "not_expected" },
                "newHazardCheck": { "answer": "none_identified" } } }
```

`expectedRevision` and `expectedDependencyBasis` are the `record.revision` and `basis.dependencyBasis` of `GET /v1/sms/records/<id>`, read just before.

**Accepting** the residual risk is signed by a person whose authority covers its level:

```sh
pnpm ledger safety accept H-003 --reason "Stand-off in place"                       # Rowan: Green, low risk
pnpm ledger safety accept H-001 --reason "Traffic receiver and notices in place"    # Jordan: Yellow, medium risk
pnpm ledger safety accept H-004 --reason "..."
# Not sent. “Example Ridge risk matrix” says Red risk may not be accepted: Stop the affected operation.
#   Reassess it with further controls.
```

A risk at a level nobody may accept is refused to everyone, in the matrix's own words (`409 risk_not_acceptable`). It stays awaiting acceptance, waiting on nobody, until a person reassesses it with further controls; the Safety home says so.

## 7. Documents

A document is a text or Markdown file with a few stated values above it, between two lines of three dashes:

```markdown
---
id: ERS-POL-1
title: Safety policy
type: safety_policy
owner: Avery Example
number: ERS-POL-1
revision: "2"
summary: Example Ridge Survey's commitment to safety, how it reports, and who is accountable.
changeReason: The policy in force since January, entered in Ledger as it is.
reviewDue: 2027-01-15
---
# Safety policy
...
```

`type` is one of `safety_policy`, `accountable_executive_designation`, `roles_and_authority`, `emergency_response_plan`, `sms_manual`, `procedure`, `safety_notice`, `oem_manual`, `service_bulletin`, `specification`, `certificate`, `recordkeeping_plan` or `other`. `purposes` may list the purposes an adopted rule pack offers (`GET /v1/organization/document-purposes`). The draft is a controlled revision (`sms.document.2`, authored by the organization):

```sh
pnpm ledger safety draft document examples/first-operator/safety/safety-policy.md
pnpm ledger safety review ERS-POL-1 --reason "Matches the signed paper copy"    # a person with sms:write
pnpm ledger safety adopt document ERS-POL-1 --reason "Our policy"              # a person who may adopt; signed
pnpm ledger safety issue ERS-POL-1 --recipient everyone --reason "The policy in force"
```

```http
POST /v1/commands  { "kind": "decision.record", ..., "decision": { "kind": "document.review", "note": "...", "versionNumber": 1, "attachmentIds": [] } }
POST /v1/commands  { "kind": "decision.record", ..., "decision": { "kind": "document.issue", "note": "...", "versionNumber": 1,
                     "adoptionId": "<the document.adopt decision's id>", "recipientIds": ["<person id>", ...] } }
```

An issue takes effect when it is recorded, or later with `--from <date>`; it cannot be backdated. Each reader acknowledges it in the web app.

## 8. Audits and reviews

An audit, a management review, an investigation or another safety assurance record is a YAML or JSON file with its findings and the actions it sets, each action with an owner and a due date:

```yaml
id: ERS-IA-2026-1
title: Internal audit, February 2026
owner: Rowan Example
type: audit
performedOn: 2026-02-10
completedOn: 2026-02-12
scope: Line inspection flights against the waiver and the operations manual, September to January.
examined: 40 flight records, the training records of four pilots, two flights observed from the operations room.
findings:
  - { id: F1, text: Three preflight checklists were not signed by the pilot in command. }
actions:
  - { id: A1, what: Brief every pilot on signing the preflight checklist., owner: Rowan Example, due: 2026-03-15, finding: F1 }
```

`type` is one of `audit`, `program_evaluation`, `occurrence_investigation`, `noncompliance_investigation`, `management_review`, `change_assessment`, `hazard_notice_sent` or `hazard_notice_received`; some ask for one more value ([Safety assurance records](../design/assurance-records.md)).

An investigation (either type) and an assessment of a change may also list what caused the event and what contributed to it, in the organization's own words, whatever method it used to find them. A finding names the causes behind it, and an action the cause it addresses:

```yaml
type: occurrence_investigation
occurredOn: 2026-03-02
causes:
  - { id: C1, kind: cause, statement: The battery was below the stated minimum at takeoff. }
  - { id: C2, kind: contributing_factor, statement: The preflight checklist has no line for the battery level. }
findings:
  - { id: F1, text: The aircraft took off with a battery at 31 percent., causes: [C1, C2] }
actions:
  - { id: A1, what: Add the battery level to the preflight checklist., owner: Rowan Example, due: 2026-04-15, finding: F1, cause: C2 }
```

`kind` is `cause` or `contributing_factor`; left out, it is `cause`. The other types list no causes, and a file that gives them one is refused. `safety check` counts the causes it read, and `safety close-action` prints the cause the action addresses.

An audit or an evaluation of the safety program may be run from a question list that a pack the organization has adopted declares ([`examples/audit-question-list`](../../examples/audit-question-list/README.md) has an invented one). The file names the list and gives the answers; the client copies the questions from Ledger, so the file never retypes them:

```yaml
type: audit
questionList: { id: example-ridge-audits.operations-audit, version: 1 }
answers:
  - { question: Q1, answer: nothing_found }
  - { question: Q3, answer: something_found, note: Two batteries are not in the log. }
  - { question: Q4, answer: not_looked_at, note: The inspection records were at the other site. }
findings:
  - { id: F1, text: Two batteries in use are not in the battery log., question: Q3 }
```

`answer` is `nothing_found`, `something_found`, `not_looked_at` or `does_not_apply`. A question the file leaves out stays unanswered and the draft is saved part way; a person answers the rest on the record's page. Before the record can be signed every question has an answer and each "something found" has a finding that names its question. The signed record lists what was not looked at.

```sh
pnpm ledger safety draft assurance examples/first-operator/safety/internal-audit.yaml
pnpm ledger safety sign ERS-IA-2026-1 --reason "The audit as completed"                      # a person who may adopt; signed
pnpm ledger safety close-action ERS-IA-2026-1 A1 --reason "Briefed every pilot on 2026-03-10" # the action's owner
```

```http
POST /v1/commands  { "kind": "decision.record", ..., "decision": { "kind": "action.close", "note": "Briefed every pilot on 2026-03-10", "actionId": "A1" } }
```

Later, a person who may close the action records whether what was done had the effect intended, with what they looked at as the reason:

```sh
pnpm ledger safety check-action ERS-IA-2026-1 A1 --result effective --on 2026-04-20 --reason "Twelve checklists of April, all signed"
```

`--result` is `effective`, `not_effective` or `not_yet`; `not_yet` takes `--again <date>`, the day to look again. The closed action is not changed. An action in a file may state the day by which its effect is to be checked (`checkBy: 2026-04-30`), who checks it when that is not its owner (`checkOwner`), and the earlier action it follows (`follows: A1`), which is how a further action is written after a check that found no effect. The Safety home lists the checks due and overdue under the person who checks.

Signing sets the record's actions. An action not closed by its due date is listed as overdue under its owner on the Safety home. An action is closed by its owner or the record's owner, with their own credential, saying what was done.

## 9. Signing

Adopting a matrix or a document, signing an assurance record and accepting a risk are signed decisions. Ledger shows the signer the exact content first:

```http
GET /v1/sms/records/<id>/signing?meaning=matrix.adopt      # or document.adopt, assurance.sign, risk.accept
```

It returns `intent`, the sentence the person signs, `contentDigest`, `available` (with a `reason` when it is not), `basis`, and `reauthentication`: how this Ledger confirms that the signer is who they say. The decision repeats the intent and the digest:

```http
POST /v1/commands
Idempotency-Key: <a new id>
x-ledger-reauthentication: <grant>          # on a local Ledger only

{ "kind": "decision.record", "subject": { "kind": "sms", "id": "<id>" },
  "expectedRevision": <basis.revision>, "expectedDependencyBasis": "<basis.dependencyBasis>",
  "decision": { "kind": "matrix.adopt", "note": "<their reason>", "versionNumber": 1,
                "signature": { "intent": "<intent>", "contentDigest": "<contentDigest>", "reviewed": true } } }
```

Without a fresh confirmation it is refused with `403 reauthentication_required`.

- **On a local Ledger** (`reauthentication` is `local_fixture`, and `GET /v1/sign-in` reports `developmentTokens: true`), the person confirms with their own development token: `POST /v1/local/reauthentications` with `{ "credential": "<their token>" }` and the same token as bearer returns a `grant`. It lasts five minutes and is spent by one signature, sent in the `x-ledger-reauthentication` header. The client does this itself for a person's development token, and keeps the grant nowhere.
- **On a deployment** (`openid_connect`), the confirmation is a sign-in at the identity provider within the last five minutes, which only the browser does. The client prints the decision and says the person signs it on the record's page; the Safety home lists it as waiting for a person.

## 10. Safety reports received before Ledger

A report is a text or Markdown file with its stated values above the narrative:

```markdown
---
id: ERS-SR-1
owner: Rowan Example
received: email          # in_person, phone, email, paper or app
receivedAt: 2026-10-03
occurredAt: 2026-10-02
operation: Line inspection
---
What the reporter wrote, as they wrote it.
```

`reporterName`, `reporterContact`, `site` and `title` are optional. A report's title, narrative and reporter are readable only by people cleared to read reports, so a report is entered by such a person (`sms:write` and `sms:report:read`) with their own credential; the client refuses a service's. It names a report only by its id and its Ledger id: nothing of the narrative, the title or the reporter reaches what it prints, its errors or its `--json` output.

```sh
pnpm ledger safety draft report examples/first-operator/safety/safety-report-SR-1.md
```

```http
POST /v1/commands
{ "kind": "sms.record.open", "reference": "ERS-SR-1", "confidentiality": "safety_report",
  "record": { "kind": "report", "schema": "sms.report.1", "title": "Safety report ERS-SR-1", "ownerId": "<Rowan's id>",
              "body": { "narrative": "...", "occurredAt": "2026-10-02T06:00:00.000Z", "operation": "Line inspection",
                        "received": { "channel": "email", "receivedAt": "2026-10-03T06:00:00.000Z" } } } }
```

New reports come in through Ledger itself: anyone signed in reports from any screen, and a reporting link a person issues on the Safety reports screen takes them without sign-in.

### Put a reporting link on a poster

A reporting link usually goes where crews will see it: a poster in the hangar, a card in a vehicle. A person who may configure safety records does this in the browser, in one sitting:

1. Open **Safety**, then **Safety reports**. Under **Reporting links**, type a label people will recognise, such as where the poster hangs, and an expiry if you want one, and choose **Issue a reporting link**.
2. Ledger shows the link once, as an address in letters and as a QR code. Choose **Print a page for this link**. The page holds your organization's name, the label, the code, the address beneath it for anyone who cannot scan, and three sentences on what happens to a report. Nothing else on the screen is printed. To keep a file instead of paper, choose your browser's "Save as PDF" in its print dialog.
3. Print it before you leave the screen. Ledger keeps only a hash of the link, so it cannot show the link or its code again; if the page is lost, revoke the link and issue another.
4. Scan the printed code with a phone before you hang it, and check that the report page opens.

The code is drawn in your browser. The link is a secret, and it is not sent to Ledger's server or to any other service to be drawn. Whoever has the page can send reports, and nothing more: they cannot read anything already reported. If a page goes where it should not, **Revoke** the link on the same screen; the code on the page stops working at once.

A code holds an address of up to 213 characters, which is longer than a reporting link at any ordinary web address. For a longer one Ledger says so and shows the address in letters only.

## 11. Your report form: classifications and your own questions

Two things about safety reports are yours to set, in one record, the **report form**. Ledger ships no list and names no taxonomy.

- **Classifications**: what a person who handles reports marks a report with (a lost link, a battery, airspace, fatigue), so that reports of one kind can be counted by month. Up to 60.
- **Questions**: what both report forms ask besides what happened, when and where, such as the phase of flight. Up to 8, each one of a closed set of answers (2 to 12) or a short text (up to 500 characters).

```sh
pnpm ledger safety template report-form --out report-form.yaml   # an example in your own ids
pnpm ledger safety check report-form report-form.yaml            # what drafting would open; records nothing
pnpm ledger safety draft report-form report-form.yaml            # opens the draft, or records its next version
pnpm ledger safety adopt report-form RF-1                        # prints what a person would sign
pnpm ledger safety adopt report-form RF-1 --reason "Our report form"
```

On the screen it is under **Safety reports**, beside the reporting links. Drafting needs `sms:configure`; a service may draft. Adopting is a person's signature (`sms:adopt`, `decision:write`), and the form in force is the version the latest adoption names. A draft changes nothing until it is adopted.

What to know before you write it:

- **People who open a reporting link will see the questions.** The link's page shows nothing else about your organization: not its name, not the link's label, no classification. The person who adopts the form signs a statement that says so.
- **Every question is optional, on both forms, and none can be made required.** A file that marks one `required` is refused.
- **A question can identify a reporter.** "Your role", "Your base" or "Which aircraft" narrows who sent a report; in an operation of three there is one of each. The answers are read by the people cleared to read reports, with the report.
- **An id is yours and stays.** A classification, a question or a choice is never removed from a later version: mark it `retired: true`. It is then no longer offered; reports keep what they have, and the counts go on naming a retired classification as no longer offered. A label may be reworded; the id is what is counted. A version that leaves out an id the form in force lists cannot be adopted.
- **The reporter does not classify.** A person cleared to read reports does (`sms:report:read` and `sms:write`, never a service), on the report's page, where the report's content is read: one to five classifications and an optional note. Changing it is another record under their name; the report itself is never changed. To ask for the reporter's own view, ask it as a question.

**Who sees what.** What a report is classified as, and the answers to your questions, are protected like what the report says: read only with `sms:report:read`, each reading retained, and left out of every export, notice and the document a program owner reads. That a report was classified, by whom and when, is not protected.

**The counts** are under **Reports**, "Safety reports by classification": for each month, in your time zone and by when each report was received, the reports under each classification, the reports not classified and the reports received. A report with two classifications is counted under both. Only people with `sms:report:read` read them, and each reading is kept with who read and which months; everyone else is told the page is not theirs to read. There is no floor below which a number is hidden and shown to everyone instead: in a small operation a count of one says what one report was about, and the register already tells everyone the day each report arrived. How a rise reaches the rest of the organization is a person's decision, as for a report's content: a hazard raised from the reports, a safety assurance record, or an issued document, in their own words. The page prints and has no download, and the command-line client and the MCP server do not read it.

```http
POST /v1/commands
{ "kind": "sms.record.open", "reference": "RF-1",
  "record": { "kind": "report_form", "schema": "sms.report-form.1", "title": "Safety report form", "ownerId": "<Avery's id>",
              "body": { "classifications": [ { "id": "lost_link", "label": "Lost link" } ],
                        "questions": [ { "id": "phase", "label": "Phase of flight", "kind": "choice",
                                         "choices": [ { "id": "before_flight", "label": "Before flight" },
                                                      { "id": "in_flight", "label": "In flight" } ] } ] } } }

POST /v1/sms/records/<report id>/classifications
{ "classifications": ["lost_link"], "note": "Agreed at the weekly review.", "expectedSequence": 0 }
```

`expectedSequence` is how many classification records of the report you were shown (they come with the report's content, `GET /v1/sms/records/<id>/content`); if another was recorded since, the answer is 409.

## The commands

| Command | What it does | Needs |
| --- | --- | --- |
| `pnpm ledger safety home` | What is on file and what is not, what waits for a person, actions due and overdue | `sms:read` |
| `pnpm ledger safety control-types` | Every control type and what a control of it needs | `sms:read` |
| `pnpm ledger safety template <kind> [--out <file>]` | An example file of the kind | Any credential |
| `pnpm ledger safety check <kind> <file>` | What drafting the file would open; records nothing | `sms:read` |
| `pnpm ledger safety draft <kind> <file>` | Opens each item as a draft under the organization's own id; nothing twice. A report form on file gets its next version | `sms:write`; `sms:configure` for a matrix or a report form; a person with `sms:report:read` for a report |
| `pnpm ledger safety assess <hazards.csv> [--hazard <id>]...` | Prints each assessment; sends it only with `--reason` and a person's credential | `sms:write`, `decision:write`, a person |
| `pnpm ledger safety accept <hazard>` | Prints the acceptance a person would sign; signs it only with `--reason` | `decision:write` and the risk acceptance the level needs, a person |
| `pnpm ledger safety adopt matrix\|document\|report-form <id>` | The same, adopting | `decision:write`, `sms:adopt`, a person |
| `pnpm ledger safety review <document>` / `issue <document> --recipient ...` | Reviews or issues a document revision, only with `--reason` | `decision:write`, `sms:write`, a person |
| `pnpm ledger safety sign <assurance record>` | Signs it, which sets its actions, only with `--reason` | `decision:write`, `sms:adopt`, a person |
| `pnpm ledger safety check-action <assurance record> <action> --result <result>` | Records whether a closed action had the effect intended, only with `--reason`: what was looked at | `decision:write`, `sms:write`, the action's owner, the person it names to check, or the record's owner |
| `pnpm ledger safety close-action <assurance record> <action>` | Closes an action, only with `--reason`: what was done | `decision:write`, `sms:write`, the action's or the record's owner |

`<id>` is the organization's own id or the Ledger id. Add `--json` to any command for the API's data. Printed without `--reason`, a decision is only shown, and the command exits with 0 whatever credential runs it, yours included: its last line says who sends it and how. This holds for every command that prepares a person's decision, `packs adopt`, `people add`, `people set`, `people token` and `findings take` and `close` as well as the safety ones. A command exits with code 1 when Ledger refused something or the client would not send what it was asked to send (a decision with `--reason` under a service's credential, a row of a file with a problem), and with 2 for a mistake in the command.
