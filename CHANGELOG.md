# Changelog

Each release has a section here. Its **Upgrading** part says what a deployment does to move to it from the release before: whether the database must be recreated, which settings are new or changed, and what to check afterwards. [docs/upgrading.md](docs/upgrading.md) states what a release may change. What main has gained since the last release is under **Unreleased** until the next one is made; a release whose section has no Upgrading part fails the image workflow before anything is published.

## Unreleased

### Upgrading

- Run the migrations: `0094_journal_checkpoints.sql` runs forward on a database made with v0.2.0. Nothing has to be recreated.
- **Journal checkpoints are off until you give Ledger a signing key.** `pnpm checkpoint:key` prints one. Set `LEDGER_CHECKPOINT_KEY_FILE` (or `LEDGER_CHECKPOINT_KEY`) for the workers and `LEDGER_CHECKPOINT_ORIGIN` for the API and the workers; `LEDGER_CHECKPOINT_PUBLIC_KEY`, `LEDGER_CHECKPOINT_RETIRED_KEYS`, `LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE`, `LEDGER_CHECKPOINT_MINUTES` and `LEDGER_TIMESTAMP_URL` are optional. Without a key no checkpoint is made, and every screen, finding packet and production of records says so. See "Journal checkpoints" in `docs/guides/deploy.md`.
- **Finding packets and productions of records have new format names**, `ledger.finding-packet.3` and `ledger.record-production.2`, and this release's verifier reads only those. **An export made by v0.2.0 or earlier is checked with that release's verifier** (`tools/verifier` at the release's tag); its record stays listed and its file downloadable.
- **The safety export's command gives three results.** `node tools/verifier/sms-cli.mjs EXPORT.json` without `--expected-manifest-sha256` now prints `internally_consistent` and exits 2. Before, it was written to print `verified` and exit 0 there, and in fact failed without reading the file. With the digest kept at export it prints `verified` as before.
- **No setting of an existing deployment is changed** beyond the optional checkpoint variables above. The new adapters have settings of their own, read only by an adapter process that runs one of them: `ADAPTER_LOOK_BACK_HOURS` for the flight service adapter, and what [Connect a source](docs/guides/deploy.md#10-connect-a-source-run-an-adapter) lists for each.
- **No pinned digest moved.** Every shipped pack and check kind keeps its digest, so an adoption stays as it is. `value.one-of` version 2 and `record.points-total` version 1 are new and stand beside the versions a pack already uses. A pack file built with v0.2.0 loads unchanged.
- **The API changed by addition only**: two reading routes for the reports of a month (`/v1/reports/flight-time`, `/v1/reports/occurrences`), journal checkpoint and proof routes (`/v1/journal/*`), and an optional `heading` on a field of a record type.
- After the upgrade, check as after any upgrade ([docs/upgrading.md](docs/upgrading.md#after-an-upgrade)).

### Added

- Signed checkpoints of each organization's journal: a worker counts the journal's entries into one tree per organization and signs its head with the deployment's Ed25519 key, at an interval and whenever a finding packet or a production of records is made; optionally asks an RFC 3161 time-stamp authority for a token over each checkpoint; and issues beside those two exports a journal proof that the offline verifier checks against the deployment's public key (`--journal-proof`, `--checkpoint-key`, `--kept-checkpoint`). `tools/verifier/journal-check.mjs` checks a database against checkpoints kept outside it. Records, under Produced records, lists the checkpoints with each one to save as a file, and a finding packet and a production of records each say where their proof stands and let it be downloaded; the webhook of notices can be sent each checkpoint ("Send checkpoints too"); `pnpm ledger checkpoints key` and `checkpoints save --folder` keep the keys and every new checkpoint in a folder, checking that each only adds to the one before. The flight evidence bundle, the organization review bundle and the safety export carry no proof yet. `docs/design/journal-checkpoints.md` has the threat model and what is still not shown.
- `records read-log` and the `read_flight_log` tool read a GUTMA flight log (the Global UTM Association's Flight Logging Protocol, a JSON file a fleet or dock product exports), recognised from its content or with `--format gutma`: built from the published description and checked against logs the tests built, not against a product's real export.
- `records read-log` and the `read_flight_log` tool read the flight record a DJI app writes (a `.txt` file), recognised from its first bytes or with `--format dji`: the header of versions 1 to 14 and the flights of versions 1 to 12. A later version needs a key from its maker's service, which Ledger never calls: the reader stops and says so, and the command reads instead the CSV of frames the open-source `dji-log` tool writes from the file (`--format dji-frames-csv`), as a stream and by the same flight rule; `examples/dji-flight-record` shows the steps, with a column mapping as a second way. Both readers were built from the open-source `dji-log-parser` project's documentation and source and run against no real file: test them against your own before any operational use. `read-log` no longer offers a log larger than 10 MB as the records' original.
- `pnpm pack:compare <pack> <new text>` reports, rule by rule, whether each quotation a rule pack pins is unchanged, unchanged but for spacing, changed or not found in a new source text, and lists the passages no rule quotes; `--write-next` starts the next version of a pack folder, which `pnpm pack:build` refuses until a person has settled each marked quotation.
- An adapter for Skydio Cloud flights and their recorded telemetry (`pnpm adapter:run skydio-cloud-flights`), which asks the service on a schedule and reports each flight and, once uploaded, its positions, and an emulator for it with invented flights. Both are built from the service's published API reference only: the adapter has not been run against the real service and should be tested against your own account before operational use; the deployment guide lists what to compare. Its credential needs `evidence:read` beside `input:write`.
- Two reports of a calendar month, to prepare what an operator sends: flight time by aircraft and the occurrences recorded, by type. Each is a page under Reports that prints and downloads as CSV, a command (`pnpm ledger reports flight-time`, `reports occurrences`) and a read-only MCP tool, and each leads to the entry form for a provided report with the period filled in. The entry form takes starting values from its address.
- A check kind that totals the points of a record's answers and compares the total with a level, `record.points-total` version 1, with a worked example in `examples/flight-risk-assessment`.
- An adapter for DJI FlightHub 2's public cloud, `dji-flighthub2-flights`, run with `pnpm adapter:run`: each completed flight task read from the HTTP interface as a flight report with its start and completion times, and its track as positions once a person has stated the unit of the track's timestamps (`--point-times`), with the original bytes; and a guide to pointing FlightHub Sync's forwarded telemetry at the broker the existing aircraft and dock adapters read. Built from the published documentation and run against an emulator only, never against a real project: test it against your own before any operational use.
- A checklist as a record type a pack declares, worked in `examples/preflight-checklist`: a declared field may carry a `heading` that starts a section of the entry form, and `value.one-of` version 2 reads a list of fields in one rule and names each that fails.

- Causes and contributing factors on an investigation and on an assessment of a new or changed system: each a statement in the organization's own words with an id (`C1`), named by the findings it is behind and by the action that addresses it, covered by the record's signature, kept with a closed action, and read from a safety assurance file (`causes`, a finding's `causes`, an action's `cause`). A database made before is used as it is.

### Fixed

- The Ledger Lite check (`infra/verify-deployment/check-lite.mjs`) gives Ledger the pack folder the Lite file names; without it Ledger refused to start, so the check could never pass. The guides now say what was run from the published image.
- Security and verification hardening: `pnpm ledger mcp` confines file paths inside the folder it was started in (including symlinks); notice webhooks and the program owner's view refuse private/loopback addresses including after DNS resolution outside a local Ledger; `migrate()` refuses missing database role passwords outside `local` and `test`; `tools/verifier/sms-cli.mjs` and `verifySmsExport` report `internally_consistent` (exit code 2) when no manifest digest is given; `position.in-area`, `local-days.total` and `authorization.covers-flight` no longer silently pass when heights are all unchecked, hour intervals lack a start time, or an authorization states an unplaceable area.
- Additional defense-in-depth and edge-case fixes: unauthenticated `/v1/shared-records*` and `/v1/program-view` routes use their own concurrency bound and request-limit bucket apart from authenticated exports; `/v1/artifacts/:id/content` sets `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'` and `Content-Disposition: attachment`; standalone workers validate `LEDGER_ENV` and `examplePacksEnabled` defaults to false outside `local`/`test`; restricted uploads attached to ordinary safety records use a redacted label; `periods.each-recorded` counts records at exact `period.end` after an unrecorded period; `due.time-or-total` surfaces differing operator flight records; `authorization.covers-flight` flags simultaneous conflicting plans or flight records; `tools/verifier/record-production.mjs` checks ZIP bounds, local headers and trailing bytes; removed the duplicate grant-expiry sentence on Operators you follow.

## v0.2.0 (2026-11-27)

The first release published as a container image, `ghcr.io/chrisremboldt/lightcone-ledger`, for linux/amd64 and linux/arm64.

### Upgrading

- **Recreate the database.** Ledger no longer uses PostGIS: the first and fourth migrations were edited in place, so a database made with v0.1.0 no longer matches their checksums and `pnpm db:migrate` refuses it. Make a new database, run the migrations and create your organization again. Ledger is pre-release and has no converter for this.
- On a database made after that change, migrations 0090 (notices), 0091 (links to a produced set), 0092 (the queue figures for the metrics) and 0093 (grants to a program owner and the operators a program owner follows) run forward with `pnpm db:migrate`; nothing is recreated.
- PostgreSQL needs no extension any more: plain `postgres:17-alpine`, or a managed PostgreSQL 17, is enough.
- **A person who holds only reads can no longer produce records or export.** Every request of theirs that is not a read is refused, except a read sent as a POST, reporting a safety concern, their own notice settings and acknowledging what was issued to them. Give anyone who produces records the capability for it.
- **Notices are off until configured.** Email needs `LEDGER_SMTP_HOST`, `LEDGER_SMTP_FROM` and `LEDGER_PUBLIC_URL` (with `LEDGER_SMTP_PORT`, `LEDGER_SMTP_SECURE`, `LEDGER_SMTP_USER` and `LEDGER_SMTP_PASSWORD` where your server needs them), for the API and the workers both; with a mail server and no `LEDGER_PUBLIC_URL` both refuse to start. A webhook is set on People.
- **The investigation seam is gone**, with its `LEDGER_INVESTIGATOR_*` settings: remove them from your env file.
- **The example operations, weather and waiver packs have new pinned digests**: a rule that reads a station's weather report now has a greatest age for it.
- **The request limit is on** outside `LEDGER_ENV=local` and `test`: 300 requests at once and 20 a second for each person's, service's or agent's credential, 2,000 and 200 for a source's. A script that sends more with one credential is answered 429 with `Retry-After`; raise the figures with `LEDGER_REQUEST_RATE` and `LEDGER_REQUEST_BURST` (`LEDGER_SOURCE_REQUEST_*` for sources), or set `LEDGER_REQUEST_LIMIT=off`.
- Metrics are off unless `LEDGER_METRICS_LISTEN` is set. Nothing changes for a deployment that does not set it.
- After the upgrade, check as after any upgrade ([docs/upgrading.md](docs/upgrading.md#after-an-upgrade)).

### Removed

- The investigation seam, a placeholder nothing implemented, and its `LEDGER_INVESTIGATOR_*` settings.

### Added

- Records entered in the field: the web app can be installed and opens without a connection, and a flight record, a preflight assessment or a signed-in safety report written with no connection is kept on the device and sent once when the connection returns, with both the time it was written and the time Ledger received it on the record. A reload signs the person out, since no credential is kept on the device; what they wrote waits and is sent when they sign in again. The demonstration build keeps nothing.
- A program owner's view: an operator grants an organization that contracts it a read of counts (coverage of named packs, open findings by rule, links to named produced sets) for up to a year, revoked at once; the program owner's Ledger reads each operator it follows hourly through its workers, keeps every answer and failure, and shows them side by side under Reports.
- Metrics in the Prometheus text format for the API, the workers and the adapter process, each on a listener of its own (`LEDGER_METRICS_LISTEN`), and one endpoint for the one-process start: requests by route template, every queue's depth and oldest wait across organizations, how far evaluation is behind, leases held and lost, notices sent, failed and given up, observations taken in and refused, database pool use and the process's own figures. No label names an organization, a person, a credential or a record.
- A request limit per credential in each API process, with a higher limit for sources.
- [docs/upgrading.md](docs/upgrading.md), this changelog, and a check that each release carries its upgrade note.
- Record types a pack declares, with their fields, units, options and subject: a declared type gets import, the column mapping, the entry form, browse, checks, coverage and production with no change to code. An adoption pins each declaration by digest.
- Notices by email and webhook: a finding or an action assigned to a person, an action due or overdue, a document waiting for acknowledgement, and a daily or weekly digest. One append-only outbox, every attempt on record; a restricted record's notice carries its reference and a link only.
- Read-only access for an inspector (a Reader preset), and a link to one produced set of records that expires, can be revoked and records each opening without the visitor's address.
- An MCP server in the command-line client (`pnpm ledger mcp`) offering its reading commands and checks as tools; a tool that would send an adoption, a grant or a decision prepares the command for a person to run.
- Adapters for published forecasts (a type of their own, never measured weather) and for published temporary flight restrictions touching a configured region, each with an emulator; a rule that reads a station's weather report has a greatest age for it (ninety minutes unless the rule says otherwise).
- Reports with addresses of their own: a summary of a period, findings opened and closed by month and by rule, an indicator's results over time, and one flight's file as a page. Every number is a count of recorded things and links to the list it counts; a part a person may not read is named as not theirs to read. An order on browse records, People and the registers' owner; the credentials list pages past its first page.
- A design note on what core would need for crewed operations ([docs/design/crewed-operations.md](docs/design/crewed-operations.md)); nothing is built.
- Ledger Lite (`infra/compose.lite.yaml`): the API, the web app and the workers in one Node process (the image's `one-process` command), plain PostgreSQL, and the original files on a volume; keeping original files on disk (`OBJECT_STORE=disk`) is a supported choice.
- `records read-log` reads flights from an autopilot's own log (PX4 ULog, ArduPilot DataFlash, MAVLink telemetry logs) into rows of Ledger's flight record, from a new package, `packages/flight-logs`; an import can keep the log as the records' original file.
- A column mapping for an operator's own export (`records mapping`), so `records check` and `records import` read a spreadsheet as it is; Ledger keeps the export and the mapping that read it.
- An adapter for published METAR weather reports, with a new observation type, `weather.visibility@1`; `weather.wind` can state a variable direction.
- A Setup checklist a new organization opens on: what is on file and what is not, each with the action that starts it.
- An address for every screen, and one navigation bar for Flights, Safety, Records, Rules and People.
- A subject picker on record entry; paging, search and order on the registers; a native dialog for a safety report.
- Coverage opens with counts of rules by result, each a filter.
- A light and a dark theme, pages that print, a bar that fits a phone, and an account panel under the person's name.
- A Docker-only start for one computer (`infra/compose.try.yaml`), and an image published to the GitHub Container Registry for each release.

### Fixed

- One flight's file said nothing was on file for a flight Ledger holds by its own id (a flight from an order or a dock), though its records, rule results and findings were there. A flight's file under Records and under Reports, the list of flights under Records and a produced set now read a flight by whichever id names it, Ledger's or the organization's, and a finding about a flight links to its file.
- The summary of a period counts the findings open now with the open-findings list's own count, and its columns say they count findings opened in the period, closed in the period and open now. A program owner's page says its open findings are what the operator's own list showed when read, and that its coverage numbers count subjects by their latest result, not findings.
- Operators you follow: a coverage table fits its card on a wide screen and scrolls inside its own box on a phone; the reason to stop following is a styled field.
- Setup: the badge of the step that lists items sits beside its title like every other step's.
- A link to a produced set counts one opening per visit, also on `pnpm dev`.
- Mission review: a control not yet in effect says when it takes effect in the organization's time zone, and its date pill keeps to its width.
- Counts are singular for one everywhere in the web app ("1 rule", not "1 rules").
- A time field on record entry names its zone in one pair of brackets.
- An adoption or a control with no end says it has no end date instead of showing a date in the year 9999.
- The badge beside the organization's name says the same on every screen.
- On the shared-records page, the sentence after the manifest's digest has a line of its own.

## v0.1.0 (2026-11-23)

The first public release.

### Upgrading

Nothing to upgrade from: start with an empty database and run the migrations ([Deploy Ledger](docs/guides/deploy.md#5-run-the-migrations)).
