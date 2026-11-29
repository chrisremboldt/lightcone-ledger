# Recorded Federal Register documents of one rulemaking

Fetched from the Federal Register's own interface (federalregister.gov) on 2026-11-29 at 19:30 UTC with plain GET requests, no account and no key: `GET /api/v1/documents.json` searched by the regulation identifier number `2120-AL82` and by the docket `FAA-2025-1908`, oldest first, asking for exactly the fields the adapter reads (`document_number`, `type`, `action`, `title`, `publication_date`, `effective_on`, `docket_ids`, `regulation_id_numbers`, `cfr_references`, `html_url`, `correction_of`). Published government documents, kept as reference data.

`documents.jsonl` holds the four result objects, one per line, each byte for byte as the service sent it. Both searches returned the same four, in the same bytes. One prints its docket as `Docket No. FAA-FAA-2025-1908`; that is the publisher's text and is kept.

A third search, for documents of the type Rule citing 14 CFR Part 108 published on or after 2025-08-07, answered `{"description":"…","count":0}` with no `results` at all. The emulator answers a search that finds nothing the same way.

None of the four is of the type Rule. The emulator's scene `changed` adds documents that nobody published, written in `apps/emulators/src/published-text.ts` under `inventedRegisterDocuments`, each titled "Invented for a test" and numbered from `2027-90001`; they are not in this folder.
