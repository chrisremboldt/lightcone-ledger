# What comes due

Design note. No migration. Builds on the record check kinds (`record-check-kinds.md`), coverage by rule and subject (`rule-coverage.md`), related reads (`fan-out-and-related-reads.md`) and the lock order (`lock-order.md`). Worked example: `examples/maintenance-program`.

## The question

A rule that reads an inspection says, at a flight or now, whether the aircraft is past the inspection's next due time or hours in service. A maintenance controller asks the question the other way round, every week: what comes due next, and how far off is it? Ledger answered only the first.

The list has to be generic. An inspection, a manufacturer and an interval belong to a rule pack; core code may name none of them. So the question for this note is how a read knows which adopted rules state a due time or a due total, and where the total stands, without naming a rule.

## The check kind says so

A check kind may declare `comesDue`: a function from a rule's parameters and one of the kind's own results to what that result says is next due. It returns a due time, a due total with the total now, both, or neither; and it returns nothing at all when the result is not about now or the rule states no limit that a growing total approaches. Like `summaryValues` and `parameterProblems` it is outside the kind's definition and its digest, so declaring it changes no shipped kind and moves no pin.

Two kinds declare it:

- `due.time-or-total@1`, for a result asked as of now: the next due time and the next due total of the due record in effect, with the total now. A result asked as of a flight's takeoff says nothing about now and is left out.
- `total.from-opening@1`, when the rule compares the total with an upper limit (`at_most` or `below`): the limit is the due total. A total only grows, so a total under an upper limit is something that comes due; a total with a lower limit, or with none, is not.

The read lists the latest result of every rule of the adoptions in effect whose kind declares `comesDue`, for every subject the rule was evaluated for, and works out only the distance: the days from today to the due day, on the organization's calendar, and the due total less the total now. What is listed is exactly what the organization adopted, under each rule's own title and quoted text. An organization that adopted no such rule sees an empty list that says so. A new kind of thing that comes due is a rule pack, and where no kind fits, a check kind that declares `comesDue`; the read, the route, the pages, the command and the tool do not change.

`value.within-limit@2` does not declare it. A recorded value within a limit is as often a wind or a height as a count that only grows, and the kind cannot tell which; a rule that wants its limit listed reads it with `total.from-opening@1`, as the example's battery rule does.

## One function serves the check and the look ahead

The due time, the due total and the total now are the kind's own arithmetic: `evaluate` computes them and records them in the result's details (`dueAt`, `dueTotal`, `total`; `limit`, `total`). `comesDue` reads those details and computes nothing a second time, so the list cannot state a figure the rule's own result does not.

The results are the ones the evaluator already records: the latest evaluation of each rule and subject under the adoption in effect, as coverage reads them. The list is not stored. It is made when it is read, from those evaluations, under the reader's own scope, and takes no row or advisory lock.

**Evaluating again at the moment of the read was considered and left out.** An evaluation reads at an evidence cut, and taking a cut locks the subject's evidence; a rule that reads a related subject (a part's life against its aircraft's flights) resolves and locks that subject too. A read path that did the same would take the locks reads never take, or would re-implement the evaluator without them and could then state a figure that differs from the rule's recorded result for the same records. Reading the recorded result keeps one answer. Its cost is that a figure is as of the rule's latest evaluation: a record that arrived a moment ago is counted once the worker has evaluated the rule again, which it is queued to do when a record the rule reads arrives. Each item carries the time of the evaluation it came from, and the days remaining are always counted from now.

## What an item says

- **The subject**, by the organization's own id, with the subjects its rule read for it (the aircraft a part is installed on), so an aircraft's file lists its own items and those of parts whose rule read that aircraft.
- **The rule**: its pack, title, the reference of the text it quotes and the quoted text.
- **By date**: the due time, the due day in the organization's time zone, and the days from today to it. Negative once the day has passed.
- **By total**: the due total, the total now, what is left, and the unit the rule states them in. Negative once the total is past it.
- **What the total rests on.** A kind names the inputs that make up its total: the one that carries the opening balance and those that add to it. From the observations the evaluation relied on, among those inputs, the read says when the opening total is of and when the latest later record read for it was, each by the time the record itself is about; how many were added is the kind's own count where its details hold one (`total.from-opening@1`'s `additionCount`), since the evidence also names an operator's flight record that differed from a reported flight and was not counted. Hours remaining rest on the time in service on file: a total with no flight added since it is as of that total, and the page says so.
- **The reading**: the result's own sentence, as the rule's result shows it.

**Past due is listed, first.** An item whose day or total has passed stays on the list, worded as what is on file ("was due on", "past by"). It is the same fact the rule's result states and its finding carries; the list adds nothing to it, opens no finding, and says nothing about whether an aircraft may fly.

**What could not be worked out is listed apart, with the reason.** A result that states neither a due time nor a due total is not left out: no due record on file, a due record that states no next due time or total, no opening total on file up to now, an addition with no times, records that disagree. The reason is the result's own sentence. An item that states a due time and whose total could not be derived is listed by its date, and says why its total is missing. A result the rule does not apply to is left out.

## Order and filters

Days and hours have no common measure without guessing how much an aircraft will fly, and Ledger does not guess. The items are placed on each scale they state, by date and by what is left of each unit of total, soonest first, and an item takes its better place of those it has. The list is in that order (ties: the earlier date, then the least left, then the subject's id and the rule's), so the soonest by date and the least left by hours both stand at the top, in turn. Past due comes before everything else.

Two filters narrow it: within so many days, and within so many hours in service (a total whose unit is hours). An item is kept when one of the scales a filter speaks of keeps it; with no filter everything is kept. Past due is always kept. The answer counts what a filter left out, and what could not be worked out is listed whatever the filters. A third filter is one subject: its own items, and those whose rule read it.

## Who may read it

`evidence:read`, as coverage and the subject's file. A reader without it is told so and is never shown an empty list, since an empty list would say that nothing comes due.

## Told beforehand: not built

A person asking to be told when something comes within a number of days or hours of due fits the notices outbox (`notices.md`) with a key per item and due day. It needs a place for what the person asked for (the distances, per person) and a new kind of notice, and both are columns the notices tables do not have: `notice_settings` holds one switch per existing kind, and `notices.kind` is a closed list. That is a migration, so it was left out. The periodic pass would read this same list.

## Where it is

`packages/domain/src/coming-due.ts` (the read) and `check-kinds.ts` (`comesDue`); `GET /v1/coming-due`; `apps/web/src/ComingDue.tsx`, on the Records home, at `/records/due` and on an aircraft's file; `pnpm ledger records due`; the MCP tool `coming_due`.
