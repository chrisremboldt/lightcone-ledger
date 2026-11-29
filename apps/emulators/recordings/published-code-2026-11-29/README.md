# Recorded versions of 14 CFR Part 107

Fetched from the Code of Federal Regulations' own interface (ecfr.gov) on 2026-11-29 at 19:30 UTC with a plain GET request, no account and no key: `GET /api/versioner/v1/versions/title-14.json?part=107`. Published government regulation data, kept as reference data.

`title-14-part-107.jsonl` holds 27 of the answer's 176 version objects, one per line, each byte for byte as the service sent it: every version of §§ 107.1, 107.5, 107.36, 107.51 and 107.65, and of the appendix "Special Federal Aviation Regulation No. 118". The others were left out, as was the answer's summary, which the emulator writes again for what it serves. Nothing in a kept object was changed.

The same request for `part=108` answered an empty list (`{"content_versions":[],"meta":{"title":"14","part":"108","result_count":"0"}}`): the Code holds no Part 108. The emulator answers the same without a file.

The recorded versions hold nothing dated after 1 January 2026. The emulator's scene `changed` adds versions that nobody published, written in `apps/emulators/src/published-text.ts` under `inventedCodeVersions` and marked invented there; they are not in this folder.
