# Verify an export

Ledger's exports can be checked by someone who does not run Ledger and does not trust it. The verifier in `tools/verifier` needs only Node 24. It imports no Ledger package, needs no database and no network, and never runs code from the file it checks. This guide shows how to produce a finding packet, check it offline, and read the result. The other export formats work the same way and are listed at the end.

A deployment that has a signing key also signs **checkpoints** of each organization's journal, and issues beside every export a **journal proof**: a small file that shows the export is under one of them. Section 6 is about that file and what it adds.

## Terms

- **Finding packet** (`ledger.finding-packet.3`): one finding with everything needed to check it: the evaluations from the one that opened it to the latest, the pack adoption each ran under, the observations they read with their receipts and the original source bytes, any corrections, and any hazard opened from the finding. Its manifest also says where the journal's checkpoints stood when it was issued; a deployment with no signing key says `No checkpoint: this deployment has no signing key.` there.
- **Manifest digest**: the SHA-256 of the packet's canonical manifest. It identifies the exact packet that was issued.
- **Kept separately**: the manifest digest has to reach the person checking by another route than the packet itself, such as a ticket, an email or a printed record. A packet that checks out against its own digest only proves it is consistent, not that it is the one Ledger issued.
- **Checkpoint**: a signed statement of an organization's journal at a moment: how many entries it holds and the head of the tree they are counted into, signed with the deployment's key. **Journal proof** (`ledger.journal-proof.1`): the checkpoint that covers an export, the journal entry that records the export's issue, the path from each journal entry the export states to the checkpoint's head, and any time-stamp token kept for the checkpoint.
- **The deployment's public key**: what a checkpoint's signature is checked against. Like the digest, it has to reach you by another route than the files you check with it, and before you need it.

## 1. Produce a packet

Run the stack from the [README quickstart](../../README.md#from-a-source-checkout) and find a finding. The fictional Alpha Dispatch tenant has them: run the **A landing report goes missing** scene (`/?autopilot=landing`), or `pnpm scenario`.

In the web app, either:

- open **Rules → Findings by subject**, open the finding and choose **Issue a finding packet**; or
- open the decision that treated the finding. Its **Finding packet** panel offers **Issue a finding packet**, then **Download selected packet** and **Copy packet manifest digest**. The download is checked against the record's SHA-256 before it is saved.

Through the public API, with a principal that holds `evidence:read`:

1. `POST /v1/finding-packets` with `{ "findingId": "<finding id>" }` and an idempotency key. The response's `record` carries the packet's `id`, `packetSha256` and `manifestDigest`.
2. `GET /v1/finding-packets/{id}/content` returns the packet as JSON. Its headers repeat the digests: `X-Content-SHA256` and `X-Manifest-SHA256`.

Keep the manifest digest somewhere other than the packet file.

## 2. Check it offline

Copy the packet and the `tools/verifier` folder to any machine with Node 24. Nothing else is needed. Then:

```sh
node tools/verifier/finding-packet-cli.mjs packet.json \
  --expected-manifest-sha256 DIGEST_SAVED_SEPARATELY
```

The verifier prints one JSON object and exits with:

| Exit | `status` | Meaning |
| --- | --- | --- |
| `0` | `verified` | Every check passed and the manifest matches the digest you kept, or its digest is named under a checkpoint signed by the public key you gave (section 6). |
| `2` | `internally_consistent` | You gave neither an expected digest nor a journal proof with a public key. Every check passed, but nothing shows this is the packet that was issued. |
| `1` | `failed` | A check failed. `issues` names each one with a `code` and the JSON `path` of the offending item. |

A failure against the kept digest is code `packet_anchor`. A carried original whose length or SHA-256 does not match its source is `packet_original`, naming the source.

## 3. Read the result

A successful result names what was checked and against what:

| Field | What it holds |
| --- | --- |
| `status` | `verified` or `internally_consistent` |
| `format` | `ledger.finding-packet.3` |
| `packetId`, `tenantId`, `findingId`, `subjectKey` | which packet, organization, finding and subject this is |
| `manifestDigest` | the digest the verifier computed; compare it with the one you kept |
| `authenticity` | whether the manifest was checked against a digest kept separately, or is named under a signed checkpoint, in one sentence |
| `counts` | how many events, evaluations, receipts, sources and hazards the packet holds |
| `originals` | how many sources' bytes were carried, their total length, and each source left out with its digest, length and content type |
| `checkpoint` | `not_given` with the packet's own statement about checkpoints, or what the journal proof showed (section 6) |
| `notChecked` | what the packet cannot show (section 5) |
| `limitations` | the format's own limitations, as issued |

A failed result has `status: "failed"` and `issues`, each with a `code`, a `path` and a `message`. The code says which part failed:

| Code | The part that failed |
| --- | --- |
| `packet_anchor` | the manifest does not match the digest you kept |
| `packet_format`, `packet_shape`, `packet_limits`, `packet_bound` | the packet is not the format, or exceeds its bounds |
| `packet_entry`, `packet_chain`, `packet_encoding`, `packet_tenant` | a journal event, its hash chain or its tenant |
| `packet_inventory`, `packet_counts`, `packet_duplicate` | the list of what the packet holds |
| `packet_evaluation`, `packet_adoption` | an evaluation, or the adoption it ran under |
| `packet_observation`, `packet_correction`, `packet_subject_state` | what an evaluation read |
| `packet_original` | a carried original's bytes |
| `packet_hazard`, `packet_treatment` | a hazard or decision about the finding |
| `packet_statements` | the plain-language statements |
| `packet_checkpoint` | the manifest's statement about checkpoints is missing or not in its exact words |
| `checkpoint_…`, `timestamp_imprint` | the journal proof (section 6) |

## 4. What it checks

In plain terms, the verifier checks that:

- every journal event's envelope recomputes to its digest and entry hash, belongs to the packet's tenant, and links to its neighbours in the same stream;
- the inventory lists exactly what the packet holds, each under its digest, and the counts match;
- each evaluation is about the finding's subject, pack and rule, and the evaluations run from the first to the latest;
- each adoption's pack digest recomputes, and its rule digest, organization and mode (shadow or active) match each evaluation that names it;
- each observation an evaluation read is linked to its receipt and source, and lies inside the evaluation's input cut;
- each original carried as `bytesBase64` decodes to bytes whose length and SHA-256 match the source, and those left out to keep within 1 MiB are listed and left out largest first;
- each hazard opened from the finding pins one of the packet's evaluations by digest;
- the plain-language statements match the modes and kinds of rule text;
- the manifest says where the journal's checkpoints stood, in one of the two sentences a deployment makes.

The verifier contains no code specific to a rule, pack or observation type. Every check follows the references the records make, so a packet about a rule from your own pack verifies with the same tool. `docs/design/finding-packets.md` records the format decisions.

## 5. What it cannot show

Every result lists under `notChecked` what a packet cannot prove, whatever else you gave. Read that list before you rely on a result. It includes:

- that the packet's journal entries are in the organization's journal, unless you give the journal proof and the deployment's public key;
- that the packet holds every event of the journal, or a complete history before it;
- that the evaluator's logic was right: the verifier checks what the evaluation recorded, it does not run the rule again;
- the rule content behind a rule digest, beyond what the adoption carries;
- source bytes left out to keep within the bound (their digests are still checked when you have the bytes).

A verified packet says that the records are intact and consistent with each other and with the digest you kept. What they mean is for a person to decide.

## 6. The journal proof

The checks above show that a packet is consistent with itself and with a digest you kept. They do not show that its journal entries are the organization's journal, or when anything existed. A deployment with a signing key adds that, as far as a signature can.

**Get the proof.** The checkpoint that covers a packet is signed after the packet is issued, usually within a minute, so the proof is a second file. `GET /v1/finding-packets/{id}/journal-proof` (and the same path under `/v1/record-productions`, `/v1/exports`, `/v1/subject-exports` and `/v1/sms/exports`) answers `state`: `ready` with the `proof`, `waiting` until the checkpoint exists, or `none` when the deployment has no signing key. Save `proof` as a file beside the packet. Asked again later, the same export gets the same proof, with whatever time-stamp tokens have been kept by then.

**Get the public key, once, beforehand.** `GET /v1/journal/keys` needs no sign-in and gives the current key and every retired one; with `Accept: text/plain` it is a page to print. Keep it somewhere the deployment cannot write. A key you read from the deployment on the day you check is the deployment's word about itself.

**Check.**

```sh
node tools/verifier/finding-packet-cli.mjs packet.json \
  --journal-proof proof.json --checkpoint-key keys.txt
```

`--checkpoint-key` takes the key in base64, a PEM file, or the keys page as you saved it, and can be given more than once. With the proof and the key the verifier checks that:

- the checkpoint is a signed checkpoint and its signature verifies under a key you gave (`checkpoint_format`, `checkpoint_key` for another key, `checkpoint_signature`);
- the journal entry that records the packet's issue recomputes, is of the packet's organization, names the packet's manifest digest, and is under the checkpoint's head (`checkpoint_issue`): so a packet changed after it was issued fails here, without a digest kept separately;
- every journal entry the packet carries is under the same head, at the stream and sequence it states (`checkpoint_position`).

The result's `checkpoint` then gives the journal's name in its checkpoints (`origin`), the number of entries (`treeSize`), `signedAt`, the key's SHA-256, how many positions were proved, and `status: "verified"`. Without `--checkpoint-key` the proofs are still followed to the head, the status is `unsigned`, and the packet stays `internally_consistent`.

**The signed time is the deployment's own.** A checkpoint carries the time the deployment stated, signed with the same key under a name of its own (`…/clock`). It is the deployment's statement, not a witness, and adds no independence: the result says so in `signedTimeIs`.

**A time from outside.** Where the deployment names a time-stamp authority, the proof carries the authority's RFC 3161 token over the checkpoint. The verifier reads only what binds the token to the checkpoint: that it is about this checkpoint's SHA-256 (`timestamp_imprint` if it is about another), and the time it states. It does not check the authority's signature or certificate. `--write-timestamp DIRECTORY` writes the checkpoint and each token as files and prints the command that does, to run with the root certificate the authority publishes:

```sh
openssl ts -verify -in checkpoint-1204.tsr -data checkpoint-1204.txt -CAfile AUTHORITY-ROOT.pem
```

A token in a form the verifier does not read is reported as `not_checked` with the reason, never as a failure.

**Checkpoints you kept.** A signature shows that the deployment's key made a statement, not that it is the only one: whoever holds the key and the database can rewrite the journal and sign it again. What shows that is a checkpoint held outside the deployment from before. Give each one you kept, with the proof that the journal only grew from it to the proof's checkpoint (`GET /v1/journal/consistency?first=COUNT&second=COUNT`, saved as a file):

```sh
node tools/verifier/finding-packet-cli.mjs packet.json --journal-proof proof.json --checkpoint-key keys.txt \
  --kept-checkpoint kept-2026-11-01.txt --consistency consistency.json
```

A journal rebuilt after the kept checkpoint fails with `checkpoint_consistency`. An entry that states it was received more than five minutes before the signed time of a kept checkpoint that does not cover it fails with `checkpoint_backdated`: it was added to the journal after the time it states.

**What the result still lists under `notChecked`**, depending on what you brought:

- with no proof: that nothing shows the export or its journal positions are under a checkpoint the deployment signed, or when its records existed;
- with a proof and no key: that nothing shows who signed the checkpoint;
- with a proof: that this is the only history the deployment signed;
- with a token: the time-stamp authority's own signature and certificate; with none: any time from outside the deployment;
- with a key: that the public key is the deployment's. It is the key you gave.

## 7. Try it without the stack

You can watch the verifier work before you run Ledger at all. The unit tests build finding packets from fixed, fictional records (a toy rule and the example operations pack's battery reserve rule), with no database:

```sh
pnpm exec vitest run tests/unit/finding-packet-verifier.test.ts tests/unit/journal-proof-verifier.test.ts
```

Each test changes one thing in a good packet (an envelope byte, a count, a carried original) or in its proof (another key, another position, a journal rebuilt after a kept checkpoint, a backdated entry, a token about another digest) and expects the verifier to fail with the named code. Read the test names to see which tampering each check catches.

## 8. The other export formats

Each has its own command, with the same rule: keep the manifest digest separately and pass it in. Each also takes the journal proof issued beside the export and the deployment's public key, with the options of section 6.

| Export | Produced by | Check it with |
| --- | --- | --- |
| Flight evidence bundle (`ledger.flight-evidence.3`) | a flight decision's **Download evidence bundle**; `POST /v1/exports` | `pnpm verify:bundle BUNDLE.json --expected-manifest-sha256 DIGEST --rebuild-dir EMPTY_DIRECTORY` (runs `node tools/verifier/cli.mjs`) |
| Organization review bundle (`ledger.subject-evidence.3`) | `POST /v1/subject-exports` | the same `cli.mjs` |
| Safety export (`ledger.sms-export.2`) | `POST /v1/sms/exports` | `node tools/verifier/sms-cli.mjs EXPORT.json --expected-manifest-sha256 DIGEST`, or with `--journal-proof` and `--checkpoint-key` |
| Decision packet (`ledger.decision-packet.1`, `.2`) | no longer issued; earlier packets stay downloadable | `node tools/verifier/decision-packet-cli.mjs PACKET.json --expected-manifest-sha256 DIGEST` |
| Records produced on request (`ledger.record-production.2`, a .zip) | **Records → Produce records**; `POST /v1/record-productions` | `node tools/verifier/record-production-cli.mjs RECORDS.zip --expected-manifest-sha256 DIGEST`, or with `--journal-proof` and `--checkpoint-key` as in section 6 |

The evidence bundle verifier also rebuilds the cuts a decision was made on into `--rebuild-dir`, and exits `2` when integrity holds but that rebuild is not possible. `tools/verifier/README.md` describes each verifier in full.

Every one of these but the decision packet says inside itself where the journal's checkpoints stood, and has a journal proof. For the flight evidence bundle and the organization review bundle the proof covers the entry that records the bundle's issue and the head of every stream the bundle carries; their command still needs the digest you kept, and adds the checkpoint to its result. The safety export states no journal position, so its proof covers the entry that records its issue, which names the file's manifest digest; its command gives the same three results as the others: `verified` with the digest or with the proof and the public key, and without either `internally_consistent`, exit `2`.

A bundle or a safety export made by release 0.2.0 or earlier has an earlier format name. This release's commands refuse it and say so: check it with that release's verifier.

**Exports made by an earlier release.** This verifier reads one version of each format. A finding packet of `ledger.finding-packet.2` or `.1`, or a production of `ledger.record-production.1`, made by release 0.2.0 or earlier, is checked with that release's verifier (`tools/verifier` at the release's tag); this one refuses it and says so. Its record stays listed and its file downloadable.

### Records produced on request

An organization produces its records for an inspector from the **Records** screen (**Produce records**, or **Produce these records** on a pilot's, aircraft's or flight's file), or with `POST /v1/record-productions`, giving subjects, record types, dates, the reason and who asked. The result is one .zip and a manifest SHA-256 (`manifestSha256`, also the `X-Manifest-SHA256` header of `GET /v1/record-productions/{id}/content`). The organization sends the digest by another route than the file.

The inspector opens `index.html` in any browser to read and print the records: who produced them, when, why, for whom, the selection, a table per record type, the original files with their SHA-256, and under **Journal checkpoint** where the journal's signed checkpoints stood when the file was made, with the latest signed checkpoint in full when there is one. The CSV files under `records/` open in a spreadsheet; open them as text or import them, because cells are written as recorded and a spreadsheet may read one that starts with `=` as a formula.

To check the file, with Node 24 and the `tools/verifier` folder only:

```sh
node tools/verifier/record-production-cli.mjs records.zip --expected-manifest-sha256 DIGEST_SENT_SEPARATELY
```

| Exit | `status` | Meaning |
| --- | --- | --- |
| `0` | `verified` | Every check passed and `manifest.json` matches the digest you were sent, or its SHA-256 is named under a checkpoint signed by the public key you gave. |
| `2` | `internally_consistent` | Neither was given. The file is consistent, but nothing shows it is the file that was produced. |
| `1` | `failed` | `issues` names each failed check with a `code` and a path. |

It checks that the .zip is plain (no encryption, every entry's CRC-32 and length), that every file `manifest.json` lists is present with its length and SHA-256 and that no file is unlisted (`file_missing`, `file_digest`, `file_unlisted`), that `index.html` runs no script and loads nothing from elsewhere (`index_page`), that each records CSV has the rows the manifest states and names only listed original files (`records_csv`, `records_original`), that the counts match (`counts`), that included originals match their listed digests and appear only when asked for (`originals`), that the manifest says where checkpoints stood (`checkpoint_statement`), and that the manifest matches the digest you kept (`manifest_anchor`). A successful result repeats the organization, who produced the file, when, the reason, who asked, the selection and the counts.

With `--journal-proof` and `--checkpoint-key` it also checks, as in section 6, that the production's own journal entry names this manifest's SHA-256 under a signed checkpoint, and that each journal position the manifest states (each stream the records' entries are in, with its sequence and head hash) is under the same head.

Under `notChecked` it says what it cannot show: that the records are complete; that the journal positions are those of the organization's journal, unless the proof and the key were given; the names the manifest gives its journal streams, which no hash covers; that the values are true or that any requirement is met; and what the original files say beyond their length and digest. [record-productions.md](../design/record-productions.md) records the format.

## Check your work

1. Run `pnpm verify`. Among the unit tests, `tests/unit/finding-packet-verifier.test.ts` assembles packets from fixed records, tampers with them one way at a time, and expects the named failure, and `tests/unit/journal-proof-verifier.test.ts` does the same with a packet's journal proof. Both run the command-line verifier the way a stranger would: `verifyOffline` in `tests/unit/finding-packet-fixture.ts` copies `tools/verifier` into an empty temporary folder and runs it with an empty environment.
2. To test a packet about your own pack's rule, follow that test: it already builds one from the example operations pack's battery reserve rule. Copy it and pass your rule, pack and observation type.
3. By hand: issue a packet in the running app, copy the verifier and the packet to another folder, run the command above with the digest you copied, and confirm `"status":"verified"` and exit code `0`. Then change one character inside a `canonicalEnvelope` in the packet and confirm it fails with a named check.
