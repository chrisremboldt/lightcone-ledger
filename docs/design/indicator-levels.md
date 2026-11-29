# A target and an alert level an organization sets for an indicator

Status: built. Migration `0098_indicator_levels.sql`. Code: `packages/contracts/src/indicator-levels.ts`, `packages/domain/src/indicator-levels.ts` (setting, the levels in force, the comparison, the Safety home entry), `recordControlWindowIndicator` in `packages/domain/src/control-indicator-results.ts` (where a result is compared), `apps/api/src/indicator-levels.ts`, `apps/web/src/IndicatorLevelsForm.tsx`, `IndicatorAlerts.tsx`, `ReportCharts.tsx` and `report-charts.ts`. Tests: `tests/unit/indicator-levels.test.ts`, `tests/unit/report-charts.test.ts`, the last test of `tests/integration/control-windows.integration.test.ts`, and `tests/browser/indicator-levels.spec.ts`, which is written and not yet run. Builds on indicator definitions (`packages/contracts/src/indicators.ts`, `docs/guides/write-an-indicator.md`), recorded results (`packages/domain/src/control-indicator-results.ts`), reports (`reports.md`), notices (`notices.md`) and the lock order (`lock-order.md`). Paths are relative to the checkout.

## The gap

An indicator's recorded results are drawn over time at `/reports/indicators/{id}/{version}`. A definition may state `limit: { rate, label }`, which the chart draws, but no shipped definition does, and stating one means a new version of the definition. An organization cannot say "our target for low-reserve landings is 2 per 100 flights, and at 4 we want to be told".

Decided before this note: an `insufficient` result is never compared with a level. There is no score, no rating and no colour that stands for a verdict; the chart draws the lines and a sentence says what the last result was and what the levels are. No shipped indicator gains a default level.

## 1. Where the levels live: a record of their own

Two places were weighed.

- **Adoption parameters of the pack the indicator belongs to.** An indicator does not belong to a pack in the way this needs. A pack version holds rules, sections and record types; an indicator definition is registered beside it, in a registry of its own (`registerIndicatorDefinition`), and one shipped indicator is defined in the domain package with no pack file at all. An adoption's parameters are declared by rules and checked against a rule's check kind, so a level would have nowhere to be declared. If a place were made, changing a target would be a new adoption of the pack: a decision by a person with `pack:adopt` about which rules apply, which starts the queueing of the pack's rules again, to move a line on a chart. And an adoption's dates say when rules apply to flights, which is not when a level is in force for a result's window.
- **A record of its own** (chosen): set by a person who may configure safety records (`sms:configure`), in force from a day, append-only.

`indicator_levels` holds one row per setting. Nothing in it is ever changed.

| Column | What it is |
| --- | --- |
| `id` | The journal event that set it |
| `definition_id`, `definition_version` | The indicator. Levels are stated in a rate's unit, and a new version of a definition may change the unit, so levels are set for one version. For a new version the form offers the previous version's levels to start from |
| `in_force_from` | A day in the organization's time zone |
| `target`, `alert_level` | Decimals in the rate's own unit (`IndicatorDecimalPattern`); either may be absent. A row with neither ends the levels from its day |
| `least_exposure` | Optional: section 4 |
| `worse`, `unit_per`, `unit_label`, `exposure_unit` | Copied from the definition when the row is written, so the row reads by itself |
| `tell` | Up to 20 people of the organization to be told at the alert level |
| `reason` | The person's words, up to 1000 characters, required |
| `actor_id`, `recorded_at` | Who set it and when |

The levels in force on a day are the row with the latest `in_force_from` on or before that day, and of two rows for the same day the one recorded later. A mistake is corrected by another row for the same day; the earlier row stays in the history. A day in the past is allowed, since an organization that starts using Ledger has had its targets for some time, and so is a day to come.

`POST /v1/indicators/{id}/versions/{version}/levels`, by a person, with `sms:configure`. It carries the id of the latest row the person was shown (or none); if another was set meanwhile it conflicts. It is refused when the indicator is not registered, when the target is on the worse side of the alert level, when a person named in `tell` is not an active person who may read indicator results (`evidence:read`), or when there is no reason. The journal event is `indicator.levels.set` on the stream `indicator-levels:<id>@<version>`. It is not signed: it changes no result, grants nothing and is undone by another row, like issuing a reporting link, which the same capability does.

`GET` on the same path lists every row, newest first, with who set it, for anyone who reads indicator results or configures safety records. To a person who may set the levels it also lists the people who can be named in `tell`.

## 2. Two levels, and which way is worse

A target and an alert level. The definition says which way is worse: an indicator definition gains an optional field, `worse: 'higher' | 'lower'`. Absent, a higher rate is worse.

This moves no shipped digest. A definition's digest is the canonical digest of its content (`defineIndicator`), and a field that is absent is not in the content, exactly as `limit` is absent from every shipped definition today. The nine shipped indicators count events nobody wants, and stay as they are; `tests/unit/indicator-levels.test.ts` pins each digest. An indicator for which lower is worse, such as checklists completed per 100 flights, is a new definition that states `worse: 'lower'`. Reading an absent field as "higher" is not a guess about a shipped definition: the format counts events against exposure, the schema's description says what absence means, and the levels form states it ("For this indicator a higher rate is worse").

The definition's own `limit` is removed. No shipped definition sets one, so no digest moves, and Ledger keeps no old shape beside a new one. A line an author draws for every organization and a line an organization sets for itself would be two things on one chart with one name between them; the decision already taken is that levels are an organization's own. `reports.md` and the README's "An indicator's limit" are rewritten accordingly.

The target must not be on the worse side of the alert level: at most the alert level where higher is worse, at least where lower is worse.

## 3. What happens at the alert level

### Compared once, when a result is recorded

A result is compared in the transaction that records it (`recordControlWindowIndicator`), with the levels on file at that moment that are in force on the last day of the result's window, in the organization's time zone. The comparison is kept as a row of `indicator_level_comparisons`, append-only, one per result, written only when such levels exist:

- `within`: the rate is on the better side of the alert level;
- `at_or_beyond_alert`: the rate equals the alert level or is on its worse side;
- `not_compared`, with why: `insufficient`, `conflicting`, `below_least_exposure`, or `no_alert_level`.

It also says where the rate stands to the target (better, at, beyond), which the chart's sentence and table use. A result with a target and no alert level is `not_compared` (`no_alert_level`) and still says where it stands to the target. The comparison is of exact fractions: the result's rate is kept as a fraction (`rate.value`) and a level is a decimal, so nothing is rounded before comparing. Where the rounded rate reads the same as the level and the exact one differs, the sentence gives the fraction.

The comparison is a row of its own and not a field of the result, because a recorded result has a digest that a person's review binds (`ledger.control-indicator-result.1`); the result and its digest stay exactly as they are. It is stored and not worked out again on reading, because a level set later for a past day must not change what a result was compared with: what was said at the time stays said. Setting or changing levels compares nothing already recorded and sends nothing; the form says so.

### The Safety home

Under what needs attention the home gains "Indicators at their alert level". An indicator is listed while its most recently recorded compared result is `at_or_beyond_alert`. A later result that was not compared neither clears nor repeats the entry; the entry then says a later result was recorded and not compared, and why. The entry says, for example:

> Low-reserve landings per 100 flights: 4.55 per 100 flights for 1 January to 31 March 2026 (2 in 44 flights). The alert level is 4 per 100 flights, set by Avery Example on 5 January 2026.

with a link to the chart. The section is shown only while an indicator is listed. It has no tone of its own and no verdict word. It is not a finding: no rule is evaluated, no finding is opened and no hazard is raised. A person reads it and decides. The part needs `evidence:read`, as indicator results do; to a person without it the part is named as not theirs to read, never an empty list.

### One notice

`notices` gains the kind `indicator_level`. When a result is compared as `at_or_beyond_alert` and the result compared before it for the same indicator, in the order they were recorded, was not (or there was none), one notice is written for each person the levels row names in `tell`, in the recording transaction, with the key `indicator.alert:<result id>`. The result's id is its journal event, so a retried command writes nothing twice. A result beyond the level after another beyond it writes nothing: the notice repeats only after a result within the level. Results that were not compared are skipped when looking for the one before.

The notice carries the organization, the indicator's title, the window, the rate with its count and exposure, the alert level, who set it and when, who recorded the result, and the path of the chart. A named person who no longer reads indicator results, has no address or turned the kind off gets none, as for every notice; the organization's webhook hears it. The person who recorded the result is not emailed about their own act. `notice_settings` gains the choice, on by default. The digest does not list it: the home does.

The order is the order of recording, not of windows, because the notice is written when a result is recorded and must depend only on what was on file then. An organization that records an old window late is told about it if it is beyond the level and the result recorded before it was not.

## 4. Too little flying

A rate over three flights means little, and one low-reserve landing in three flights reads 33.33 per 100. The definition already says when a rate may be stated at all (`completeness.exposureMustExceed`), and that is part of its digest. How much flying an organization wants before it compares a rate with its own levels is the organization's, so it is on the levels row: `least_exposure`, a decimal in the exposure kind's unit (flights, flight hours).

A supported result whose exposure is below it is recorded, shown and drawn as every result is, and is not compared (`not_compared`, `below_least_exposure`). It raises nothing and clears nothing. The screen says:

> 33.33 per 100 flights over 3 flights. Not compared with the levels: Example Ridge Survey compares results over at least 20 flights.

## The chart

- The target and the alert level are each drawn as a line with steps, over the days each value was in force, so a chart of last year shows last year's levels. Each is named in words at its right end ("Target 2", "Alert level 4") and the two differ in their dashes, not only in colour.
- A result that was not compared is drawn with a ring around its mark, and the legend says so. A result that states no rate stays a hollow square on the baseline.
- The sentence under the chart says what the last result was and what the levels in force for it are: "The last result, 3.10 per 100 flights for October to December 2026, is beyond the target of 2 and within the alert level of 4." It then counts how many compared results were at or beyond the alert level.
- The table under the chart gains, for each result, the levels it was compared with and the outcome in words. A second table lists every levels row: in force from, target, alert level, least exposure, who is told, who set it, when and why, including rows a later one replaced.
- Where a row set later for a past day makes a drawn line differ from what a result was compared with, the table shows both; the stored comparison is what was said at the time.

## The migration

One file, `0098_indicator_levels.sql`:

1. `indicator_levels` and `indicator_level_comparisons`, each with row-level security by organization written like the tables beside them and the `ledger_forbid_history_mutation` trigger. A comparison has a foreign key to its result and to the levels row it was compared with.
2. The check on `notices.kind` restated with `indicator_level` added, and `notice_settings` gains `indicator_level boolean NOT NULL DEFAULT true`. The check is written against the text migration 0097 leaves, which added `published_text`.

No existing row changes and no database needs to be made again.

## Locks

Results of one indicator recorded at once must agree on which came before. Both commands take a per-key advisory lock of group 2, `indicator-levels|<organization>|<id>@<version>`:

- **Setting levels:** 0 caller → 2 the idempotency key → 2 `indicator-levels|…` → 6 the stream `indicator-levels:<id>@<version>` → the new row.
- **Recording a result:** 0 caller → 2 the idempotency key → 2 `control-window-revision` → 2 `indicator-levels|…` → 6 the window's stream → the result and its comparison → 8 the notices, inserted with `ON CONFLICT DO NOTHING`.

Within group 2 the order is always the window's key before the indicator's; setting levels takes only the second. `lock-order.md` gains the key and that sentence.

## Tests

- Integration, `tests/integration/indicator-levels.integration.test.ts`, results recorded in this order against an alert level of 4 where higher is worse: within (no entry, no notice); at exactly 4 (entry and one notice); beyond (entry stays, no second notice); back within (entry gone, no notice); beyond again (entry and a second notice); insufficient (not compared, entry stays, no notice); below the least exposure (the same). Then the same with `worse: 'lower'`.
- A level set for a past day after a result was recorded changes no stored comparison. A retried recording writes one comparison and one notice. Two recordings at once write one notice. A person without `sms:configure` cannot set levels; a target on the worse side of the alert level is refused; another organization reads none of it.
- Unit: exact comparison at a rate that rounds to the level; the levels in force on a day, with two rows for one day; the chart's step lines and sentence (`tests/unit/report-charts.test.ts`); the three shipped definitions' digests unchanged; a definition that states `limit` is refused.
- Browser spec, `tests/browser/indicator-levels.spec.ts`: set levels, see the lines and the sentence, record a result beyond the alert level, see the home entry, change the levels and see both rows in the history.

## Considered and left out

- **Levels per control or per window.** The chart of an indicator draws the results of every control that uses it, and the levels are the organization's for the indicator. Levels for one control would be a column on the row; nothing here prevents it.
- **Comparing again when levels change.** It would raise and clear entries without any new result. A person who wants a past result compared with new levels records the result again.
- **Levels in a program owner's document or an export.** Not asked for; nothing reads them.
- **A default level shipped with an indicator.** Decided against before this note.

## What the build touches

The migration; `packages/contracts/src/indicators.ts` (`worse` added, `limit` removed), a contract for levels and comparisons, the reports contract (the history gains levels and comparisons) and the notice content; a domain module for levels, with changes to `control-indicator-results.ts`, `reports.ts`, `sms-reads.ts` (the home part) and the notice modules; two routes; the levels form and history, the chart (`report-charts.ts`, `ReportsArea.tsx`), the home part and the notice choice on the account panel in the web app; the email's text; the tests above; `docs/guides/write-an-indicator.md`, `reports.md`, `notices.md`, `lock-order.md` and the README. The OpenAPI document and the typed client are generated again. The indicator history's answer and the Safety home's answer change shape, so the recorded scenes that open either are recorded again.
