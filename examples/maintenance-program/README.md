# A maintenance program as a pack, and what comes due

Example Ridge Survey maintains its aircraft to a manufacturer's schedule and to a chapter of its own operations manual: an airframe inspection every so many flight hours or months, a propeller set replaced at its life limit, a flight battery retired at a number of charge cycles, and no flight after maintenance until the aircraft is returned to service. This folder is that program as a pack: four rules over records Ledger already keeps and one record type the pack declares. No code changes.

Everything here is invented and made for this example: the operator, its manual, the manufacturer "Fictional Rotor Works", the FR-8 aircraft and its schedule. It is not the schedule of any aircraft. Write your own pack from your own manufacturer's manual and your own procedures.

A rule reports what is on file and what is not, and a named person decides what to do about a finding. Nothing here says whether an aircraft may fly.

[Your maintenance schedule](../../docs/guides/set-up-your-organization.md#your-maintenance-schedule) is the guide; [What comes due](../../docs/design/coming-due.md) says how the list is made.

| File | What it is |
| --- | --- |
| `source.txt` | Chapter 9 of the manual, and its Appendix M, which reproduces the manufacturer's schedule. A pack description quotes one source file, so the two are one text. |
| `pack.yaml` | The pack `example-ridge-maintenance`: the record type `example-ridge-maintenance.battery-cycles` under `recordTypes`, and four rules, each quoting a paragraph. |
| `records/aircraft.inspection.csv` | The latest airframe inspection of three aircraft, each stating when the next is due by date and by hours in service. |
| `records/aircraft.time-in-service.csv` | Each aircraft's total time in service through 1 November 2026. |
| `records/flight.record.csv` | Three flights since, one on each aircraft. |
| `records/component.life-limit.csv` | Two propeller sets, each with its life limit, the aircraft it is installed on and its time at installation. |
| `records/maintenance.action.csv` | Two maintenance actions: one returned to service, one not. |
| `records/example-ridge-maintenance.battery-cycles.csv` | A battery's cycle count as the battery reported it, and one charge since. |

## The rules

| Rule | What it reads | Check kind |
| --- | --- | --- |
| `airframe-inspection` (M.2) | Each aircraft's latest `aircraft.inspection`, against now and against its hours in service: its latest complete `aircraft.time-in-service` total plus the flights since, from `flight.report` or else `flight.record`. | `due.time-or-total` |
| `propeller-life` (M.3) | Each part's `component.life-limit`: its time at installation plus the flights of the aircraft it names since it was installed, against its life limit. | `total.from-opening` |
| `battery-cycles` (9.2, M.4) | Each battery's latest cycle count plus the charges recorded since, against the number of cycles your organization sets when it adopts the pack. | `total.from-opening` |
| `returned-to-service` (9.3) | Each flight: the latest `maintenance.action` on its aircraft before the takeoff, and whether it is recorded as returned to service. | `value.recorded-as` |

- **Where an interval is a parameter.** The manual leaves the battery's cycles to the maintenance controller, up to the manufacturer's 300, so `battery-cycles` asks for `limit` when the pack is adopted. The manufacturer fixes the propeller set's life, and the part's record states it.
- **The airframe's interval is in the inspection record.** `due.time-or-total` reads the next due date and hours the inspection record states. No check kind derives them from "100 flight hours or 12 months" and the date of the inspection, so the rule's wording leaves that comparison to a person. A kind that did would be a new check kind.
- **How battery cycles reach Ledger.** No source's battery report states a cycle count: `battery.state` holds charge and warning levels only, and no built-in record type holds one. So the pack declares the record a person keeps: a row is either the count the battery reports on a day (`count`), or charges made since (`charges`). The rule adds the charges after the latest count to that count.
- **A propeller set at its limit has reached it.** The schedule says "before its time in service reaches its life limit", so the rule compares with `below`: 200 h against a limit of 200 h needs attention.
- **A part that was removed** still has its record, and the rule keeps counting its aircraft's flights. Record the removal by replacing the record once you no longer want the part listed.

## What comes due

The first three rules state when something is next due, so their latest results are also a list: **Records**, **Coming due**, at `/records/due`; on an aircraft's file; `pnpm ledger records due`; and the MCP tool `coming_due`. The fourth states nothing that comes due and is not on it. The list is made when it is read and stored nowhere; it is not a list of findings.

## Run it

On a local Ledger with an organization of your own (see [Set up Ledger with a coding agent](../../docs/guides/set-up-with-a-coding-agent.md)):

```sh
pnpm pack:build examples/maintenance-program --out organization/packs
# LEDGER_PACKS_DIR names organization/packs; restart the API and the workers
pnpm ledger packs adopt example-ridge-maintenance --mode active --from 2026-11-01 --until 2027-10-31 \
  --set example-ridge-maintenance.battery-cycles.limit=295 --reason "..."
for type in aircraft.inspection aircraft.time-in-service flight.record component.life-limit maintenance.action \
  example-ridge-maintenance.battery-cycles; do
  pnpm ledger records import "$type" "examples/maintenance-program/records/$type.csv"
done
pnpm ledger coverage --pack example-ridge-maintenance
pnpm ledger records due
pnpm ledger records due --within-days 30 --within-hours 25 --subject RIDGE-AC-2
```

With these files, read on a day after 19 November 2026:

| Subject | Rule | Result | On the list |
| --- | --- | --- | --- |
| `RIDGE-AC-1` | airframe inspection | supported by the record | due 1 June 2027; 58 h left (102 h in service, due at 160 h) |
| `RIDGE-AC-2` | airframe inspection | needs attention: past its hours | past by 1 h (201 h in service, was due at 200 h); due by date 3 August 2027 |
| `RIDGE-AC-3` | airframe inspection | needs attention: past its months | was due 3 November 2026 |
| `RIDGE-PROP-1` on `RIDGE-AC-1` | propeller life | supported by the record | 48 h left (152 h, due at 200 h) |
| `RIDGE-PROP-2` on `RIDGE-AC-2` | propeller life | needs attention: at its limit | none left (200 h, was due at 200 h) |
| `RIDGE-BAT-1` | battery cycles | supported by the record | 4 cycles left (291 cycles, due at 295) |
| `RIDGE-F-903` on `RIDGE-AC-3` | returned to service | needs attention: the maintenance of 18 November is not recorded as returned to service | not on the list |

Each total says what it rests on: "Counted from the total on file at 2026-11-01 and the records since, the latest at 2026-11-16". An aircraft with no flight since its recorded total says the figure is as of that total. An inspection that states no next due date or hours, an aircraft with no time in service on file, and an aircraft with no inspection on file are listed apart as "could not be worked out", each with the sentence of its rule's result.

`tests/integration/maintenance-program.integration.test.ts` builds and adopts this pack, checks these files against the record types, records aircraft inside and past each interval, a part at its limit and a flight after maintenance with no return to service, and reads the list whole, filtered, for one aircraft and as people who may not read records. `packages/standard-packs/tests/example-pack-folders.test.ts` keeps the folder building. The commands above were run once as written against a local stack, for an organization made with `pnpm org:create`, and gave the table above; if a test and this page disagree, the test is right.
