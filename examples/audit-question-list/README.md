# An audit run from a list of questions

Example Ridge Survey's safety manager audits the operation twice a year from a list of questions. The pack in this folder declares that list as data, so an audit recorded in Ledger is run from it: each question answered, each thing found recorded against the question it came from, and what was not looked at listed on the signed record. No code changes.

Everything here is invented: the operator, its manual and its questions. The list is an example of the format and nothing more. It is no standard's and no regulator's list, and answering it says nothing about any requirement. Write your own from your own manual.

[An audit run from a list of questions](../../docs/design/audit-question-lists.md) says where a list lives, how it is versioned and why a record keeps its own copy.

| File | What it is |
| --- | --- |
| `source.txt` | The manual's section on internal audits, as issued. |
| `pack.yaml` | The pack `example-ridge-audits`. It has no rules: it declares one question list, named by file under `questionLists`. |
| `operations-audit.yaml` | The list `example-ridge-audits.operations-audit`, version 1: six questions in three sections, some naming the passage of the manual they ask about. |

A list can also be written in full in `pack.yaml`, under `questionLists`, in the same shape.

## Run it

On a local Ledger with an organization of your own (see [Set up Ledger with a coding agent](../../docs/guides/set-up-with-a-coding-agent.md)):

```sh
pnpm pack:build examples/audit-question-list --out organization/packs
# LEDGER_PACKS_DIR names organization/packs; restart the API and the workers
pnpm ledger packs adopt example-ridge-audits --mode active --from 2026-11-01 --until 2027-10-31 --reason "..."
```

Then, under **Safety**, **Safety assurance**, **Record a safety assurance record**: choose "Audit of operational processes and systems" and, under "Question list", the list. The form shows each question with its answer and a note. A draft can be saved part way. Before it can be signed every question has an answer, one not looked at is answered so, and each "Looked at, something found" has a finding that names its question.

From a file instead, as [Bring your safety records](../../docs/guides/bring-your-safety-records.md#8-audits-and-reviews) describes: the file names the list and gives the answers, and `pnpm ledger safety draft assurance <file>` opens the draft.

## A newer version of the list

Change a question and the list is a new version: raise `version` in `operations-audit.yaml` and in `pack.yaml`, build again and adopt the pack's new version. Audits already recorded keep the version they were run from, word for word. The page of a later audit sets an earlier one from the same list beside it, question by question.
