# Signed, time-stamped checkpoints of the journal

Status: built. Migration 0094. Built: the tree and the fenced pass, checkpoints, the time-stamp job, the keys page and the consistency read, the proof for every export (finding packets, record productions, the flight evidence bundle, the organization review bundle and the safety export) with their new format versions, the `export.issue` entry of the last three, the verifier's checks, the command that checks a database against kept checkpoints, the panel of checkpoints and the proof line on each export's panel (the organization review bundle has no panel; its proof is read from the API), the webhook's tick, and the client's commands that keep checkpoints in a folder. Not built: MCP tools for checkpoints; a checkpoint is kept by a person or a scheduled command, and the reads are in the API for any client. Code: `packages/integrity/src/merkle.ts` and `signed-note.ts`, `packages/domain/src/journal-checkpoints.ts` and `journal-timestamps.ts`, `apps/workers/src/journal-checkpoints.ts`, `apps/api/src/journal-routes.ts`, `packages/contracts/src/journal-checkpoints.ts`, `packages/evidence/src/export-issue.ts`, `apps/web/src/JournalCheckpoints.tsx`, `packages/cli/src/checkpoints.ts`, `tools/verifier/checkpoint.mjs`, `journal-options.mjs` and `journal-check.mjs`. Tests: `packages/integrity/merkle.test.ts`, `tests/unit/journal-proof-verifier.test.ts`, `journal-check.test.ts` and `journal-timestamp.test.ts`, `tests/integration/journal-checkpoints.integration.test.ts`, and the stand-in authority in `tests/timestamp-authority.ts`. Builds on the journal (`packages/persistence/src/index.ts`, `packages/integrity/src/index.ts`), the exports (`packages/evidence/src`, `finding-packets.md`, `record-productions.md`, `shared-links.md`), the offline verifier (`tools/verifier`, `docs/guides/verify-an-export.md`), the worker queues and the webhook of notices (`notices.md`) and the lock order (`lock-order.md`). Paths are relative to the checkout.

It is written for two readers: the maintainer who builds from it, and an operator's auditor who asks "what does this prove". The section [What this still does not show](#what-this-still-does-not-show) is for the second as much as the first.

## The question

Ledger's journal is hash-chained and its exports verify offline. Two things are still open:

- Someone who can write to the database can rebuild the journal from some point on and chain it again. An export made afterwards verifies.
- Nothing shows **when** a record existed, other than the times Ledger itself wrote.

The answer is the one transparency logs use: a signed statement of the journal's head at a moment (a checkpoint), a short proof that an entry is under that head, a proof that a later head only added to an earlier one, and a time from a party outside the deployment. None of it binds anyone until a copy of a checkpoint is held somewhere the deployment cannot write.

## What the journal is today

### The tables

Migration `0001_foundation.sql` makes them; `0003_decision_evidence_exports.sql` adds the kept envelope.

- **`streams`**: one row per stream of an organization: `id` (a random UUID), `tenant_id`, `name`, `sequence` (how many entries it holds) and `head_hash` (the entry hash of its last entry, `''` when empty). `UNIQUE(tenant_id,name)`.
- **`journal_events`**: one row per entry, partitioned by hash of `tenant_id`: `id`, `stream_id`, `stream_sequence`, `event_type`, `principal_id`, the source columns, `occurred_at`, `effective_at`, `received_at`, `payload`, `artifact_id`, and the integrity columns `immutable_envelope` (the canonical JSON text that was hashed), `envelope_digest`, `previous_hash`, `entry_hash` and `encoding_version` (`ledger.v6.sha256.jcs.1`). `UNIQUE(tenant_id,stream_id,stream_sequence)`.

**The journal is not one chain per organization.** It is one chain per stream, and an organization has many streams: `flight:<id>`, `source:<id>`, `finding:<id>`, `rule-evaluation:<subject>`, `sms:<record>`, `record-production:<id>`, `finding-packet:<finding>`, `notices:webhook` and others, each named by the code that appends to it. Nothing orders the entries of two streams of one organization against each other, and nothing ties the stream heads together. The README's "per-tenant, hash-chained journal" is short for this; the build makes that sentence exact.

### How an entry is written, and what each hash covers

`appendEvent` (`packages/persistence/src/index.ts`) locks the stream's row `FOR UPDATE`, reads the database clock (`clock_timestamp()`) as the entry's `receivedAt`, and builds the envelope: `eventId`, `tenantId`, `streamId`, `sequence`, `type`, `schemaVersion`, `principalId`, `sourceId`, `sourceSessionId`, `occurredAt`, `effectiveAt`, `receivedAt`, `causationId`, `artifactId`, `payload`. Then:

- **`envelope_digest`** is the SHA-256 of the envelope's canonical JSON (`canonicalDigest`): sorted keys, no spaces. It covers everything the entry says, its time of receipt included.
- **`entry_hash`** (`entryHash` in `packages/integrity/src/index.ts`) is the SHA-256 of length-framed fields: the label `ledger.v6.entry.1`, the tenant id, the stream id, the sequence as eight bytes, the previous entry's hash and the envelope digest. So an entry hash covers the organization, the stream, the position, the content, and through `previous_hash` every earlier entry of **its own stream**. It covers nothing of any other stream.
- The stream's row is then updated in place to the new `sequence` and `head_hash`, and a row is added to `outbox` and to `work_items`. (`outbox` is written for every entry and read by nothing.)

No hash is keyed. Anyone who holds the entries can recompute every one of them; anyone who can write the rows can compute new ones.

### Who can change it

- A trigger (`immutable_journal`) refuses `UPDATE` and `DELETE` on `journal_events`, and the API's and the workers' roles (`ledger_app`, `ledger_worker`) hold only `SELECT` and `INSERT` on it. Both run under row-level security (`tenant_scope`: `tenant_id` must equal the transaction's `ledger.tenant_id`).
- `streams` is not history: the application role updates `sequence` and `head_hash` on every append.
- The database owner (the connection in `ledger-owner.env`, and any superuser) is not bound by row-level security, which is enabled and not forced, and can disable the trigger. The owner can rewrite a stream from any position, recompute its hashes and set its head. `infra/verify-deployment/journal-chain.mjs`, which recomputes every chain from what `psql` prints, would then report `verified`.

### What an export carries

As the exports stood before this note was built; section 5 gives each its new name, and the last three their issue entry.

| Export | Journal content it carries | Its issue is a journal entry | Digest to keep |
| --- | --- | --- | --- |
| Flight evidence bundle `ledger.flight-evidence.2` (`packages/evidence/src/index.ts`) | Every entry of every stream of the organization (`scope: whole_tenant_prefixes`, at most 5,000 entries and 2,000 streams), and for each stream its `headSequence`, `headHash` and the heads at the decision's cuts | No: a row in `export_records` only | `manifestDigest` |
| Organization review bundle `ledger.subject-evidence.2` (`subject.ts`) | The same whole prefixes | No | `manifestDigest` |
| Finding packet `ledger.finding-packet.2` (`finding-packet-assembly.ts`, `finding-packet-records.ts`) | The entries it selects (at most 512), each with its canonical envelope, `envelopeDigest`, `previousHash` and `entryHash`; not whole streams | Yes: `finding-packet.issue` on `finding-packet:<finding>`, with `manifestDigest` and `packetSha256` | `manifestDigest` |
| Records produced on request `ledger.record-production.1` (`record-productions.ts`) | No entries. `manifest.json` has `journal`: each stream the records' entries are in, by **name**, with its `sequence` and `headHash` when they were read | Yes: `record-production.produce` on `record-production:<id>`, with `manifestSha256`, `archiveSha256` and the same `journal` | `manifestSha256` |
| Safety export `ledger.sms-export.1` (`sms.ts`) | None: record versions, decisions and signatures under their own digests, no entry and no position | No: a row in `sms_exports` only | `manifestDigest` |

Decision packets (`ledger.decision-packet.1`, `.2`) are no longer issued and stay as they are.

So "the checkpoint that covers an export's journal positions" means something different for each: every stream head, some entries, some stream heads by name, or nothing.

### What the verifier checks, and what it says it does not

The verifier needs only Node 24, imports no Ledger package and no dependency. For journal entries it recomputes each envelope's digest and entry hash and checks that entries of one stream link to each other; for the two whole-prefix bundles it also checks that each stream's entries run from 1 to its stated head (`prefix_incomplete`, `prefix_gap`, `stream_head`). The record production's verifier never reads the manifest's `journal` at all. Every verifier compares the manifest with a digest the checker kept separately. For the two bundles the digest is required (`anchor_required`). For a finding packet and a record production it is optional, and without it the result is `internally_consistent`, exit 2, instead of `verified`. The safety export's command differed: it was written to print `verified` and exit 0 without a digest, adding `"manifestAnchor":"not_checked"`, though in fact it took its file for the missing digest and failed; it now gives the three results the others give.

Only two verifiers return a list named `notChecked`. `tools/verifier/record-production.mjs`:

> - That the records are complete: the file holds what the selection found when it was produced, and nothing shows that the organization recorded everything it should have.
> - That the journal positions are those of the organization’s journal: they are stated, and checking them needs the journal itself.
> - That a record’s values are true, or that any requirement is met: these are the records as the organization kept them.
> - The content of original files beyond their length and SHA-256.

`tools/verifier/finding-packet.mjs`, among the lines it returns for the version Ledger issues:

> Journal membership and complete-prefix continuity: only the links between included consecutive entries of a stream are checked.

The other formats say the same inside the file, in the manifest's `limitations`:

- flight bundle: "The canonical manifest digest is an integrity anchor to retain independently; this record is not externally timestamped, signed or anchored." Its verifier adds to its result: "The external digest anchors captured manifest contents; exporter honesty and evidence omitted before that anchor are outside this proof."
- organization review bundle: "The manifest digest must be retained independently; this record is not externally timestamped or a person’s electronic signature."
- finding packet: "The manifest digest must be retained independently; this packet is not externally timestamped, anchored or a person's electronic signature."
- safety export: "Keep the manifest digest separately. This file is not externally timestamped."

How strictly a verifier holds a manifest to its format differs. The finding packet's compares the limitations word for word and fixes the manifest's keys. The two bundles' fixes the manifest's keys and does not compare the text. The record production's and the safety export's read only the fields they use. So a new manifest field is refused by three verifiers and passed over by two. That is taken up under [Exports](#5-exports).

## Threat model

Six people, what each can do without being found out today, what they can do after this design, and which kept thing catches them. "Kept" always means held somewhere the deployment cannot write.

| Who | Unnoticed today | After this design | What catches it |
| --- | --- | --- | --- |
| **A database administrator**: the owner connection or a superuser, without the signing key | Rewrites any stream from any position and chains it again; sets stream heads; deletes entries. Every later export verifies. | Cannot sign. An entry already under a checkpoint cannot be changed without the entries, the stored tree and the stored checkpoints ceasing to agree: the worker refuses to add to a stream whose head no longer follows its last leaf, no proof can be made for a changed position, the worker does not sign over a tree that no longer gives its last checkpoint's head, and the check command names the entry. **But** an administrator who rewrites the tree as well and deletes the stored checkpoints leaves a database in which nothing disagrees, and the worker then signs the rewritten journal. Entries appended since the last checkpoint that left the deployment can be changed freely. | A checkpoint kept outside from before the change: the journal no longer reproduces its head. An export or proof handed out before the change does the same for the entries it names. |
| **Someone holding the signing key**, without the database | There is no key. Anyone can assemble an export that is consistent with itself; only a digest the organization sent separately says it is Ledger's. | Can sign a checkpoint of any journal they make up, with proofs, and present an export under it that verifies against the deployment's public key. Cannot change what the deployment's own database holds or what it serves. | Comparing with the deployment: the made-up checkpoint is not a prefix or an extension of any checkpoint the deployment made, kept or stored. A recipient alone, offline, cannot tell. |
| **Someone with both** | Everything the administrator can. | **Can rewrite the history and sign it.** The result is complete and consistent with itself, and every check that uses only the deployment passes. | Only a checkpoint held outside, or a time-stamp token from outside. A kept checkpoint from before the rewrite is not a prefix of the new history. Without one, the tokens still say something: no token dated before the rewrite covers a rewritten entry, so the earliest outside time that covers such an entry is later than the time it claims. |
| **A person who backdates a record** | Through the API they cannot set the time of receipt (the database clock sets it); they can only state when the thing happened, and both times are kept. With database access they add an entry whose time of receipt is any time they like. | Through the API: unchanged, and the first checkpoint over the entry shows it existed by then. With database access: the entry still lands at the end of the tree, after every entry any earlier checkpoint covers. A checkpoint signed after the time the entry claims, and not covering it, contradicts it. | A kept checkpoint whose time is later than the entry's claimed receipt and whose count does not reach the entry. With a token, that time is the authority's and not the deployment's. |
| **An operator who deletes an organization's recent entries**, or restores an old backup and carries on | Nothing shows it: the streams end earlier and the chains are whole. | The tree is shorter than a checkpoint that was given out, or grows again with different entries. Inside the deployment, a restored database agrees with itself. | The latest kept checkpoint: it counts more entries than the journal holds, or the journal's first entries no longer give its head. |
| **A recipient who alters an export** | Caught only if the checker holds the manifest digest sent by another route. Otherwise an altered file that was made consistent again passes as `internally_consistent`. | Caught without a separate digest: the export's own digest is in a journal entry under a signed checkpoint, and the recipient cannot sign. A recipient can still withhold the proof and present the export alone, which the verifier reports as no proof given. | The deployment's public key, obtained beforehand and not from the recipient, with the proof document. Or, as today, the digest kept separately. |

Said plainly:

- **The holder of the key can sign a rewritten history.** A signature shows that the deployment's key made a statement. It does not show that the statement is the only one, or that it is true.
- **Only a checkpoint held outside, or a token from outside, shows a rewrite by someone with the key and the database.** A deployment that keeps every checkpoint to itself has bound itself to nothing.
- A time-stamp shows that a checkpoint **existed by** a time. It never shows that something did not exist earlier, and it says nothing about entries added after it.
- The public key is only as good as the way the checker got it. A key read from the deployment on the day of the check is the deployment's word about itself.

## The design

### 1. One Merkle tree per organization

**Decision.** Each organization gets one Merkle tree over its journal entries, hashed as RFC 6962 hashes a tree. A checkpoint's head is the tree's root.

**What the head cannot be.** The question was whether the head is the chain's last hash or a tree's root. There is no chain to take the last hash of: an organization has thousands of chains.

- *Chain every entry of an organization into one chain as it is written.* Every append would take one lock per organization, so two people recording about two different flights would wait on each other, and the lock order would gain a group every command takes. It would change how every entry is written, to give a head that still needs every entry between two checkpoints to compare them.
- *Sign a list of every stream head.* A checkpoint would be as large as the number of streams, a proof that one position is under it would be the whole list, and nothing short shows that a later list only added to an earlier one.
- *A checkpoint per stream.* Thousands of signatures an hour, and nothing ties the streams together.
- *A tree.* A proof that one entry is under a checkpoint is about 20 hashes for a million entries, and so is a proof that a later checkpoint only added to an earlier one. This is the choice.

**The leaf.** A leaf is an existing entry hash: the 32 bytes that `entry_hash` holds in hex. The leaf hash is `SHA-256(0x00 || those 32 bytes)` and an inner node is `SHA-256(0x01 || left || right)`, with the split RFC 6962 defines (the largest power of two smaller than the count). Nothing new is computed from the entry: the entry hash already covers the organization, the stream, the position, the envelope and the stream's earlier entries. A proof for a stream's head entry is therefore a proof for every entry of that stream up to it.

*Considered: a leaf that hashes a canonical record of the entry (ids, sequence, entry hash).* It adds a second encoding to get wrong and commits nothing the entry hash does not.

**The order.** The tree needs an order and the journal has none across streams, so a worker assigns one: each entry gets the next leaf index (from 0) when the worker first sees it committed. The order is recorded, never derived. It is roughly the order of commit; it is exactly the order in which the deployment counted the entries, which is what a checkpoint states.

*Considered: order by `received_at`.* A transaction reads the clock before it commits, so an entry can become visible after a later-stamped one was already counted; a tree cannot take an entry in its middle.

**Can the tree be computed from the journal as stored, with no change to how entries are written?** The leaves are the stored entry hashes and `appendEvent` does not change: no new lock, no trigger on `journal_events`, no new column. The tree cannot be computed from `journal_events` **alone**, because the order is new information. It is kept in a table of its own.

**What is stored.**

- `journal_leaves`: `tenant_id`, `leaf_index`, `event_id`, `stream_id`, `stream_sequence`, `entry_hash`. Unique on the index, on the event and on the stream position. Append-only.
- `journal_tree_nodes`: `tenant_id`, `level`, `index`, `hash`, for every **complete** subtree above the leaves (the node at level L and index i covers leaves i·2^L up to (i+1)·2^L). Append-only: a complete subtree never changes. About one row per entry. The ragged right edge of the tree is never stored; it is folded from at most 64 stored nodes when a root or a proof is needed.

These are the hashes the C2SP `tlog-tiles` layout serves as files of 256. Ledger does not serve tiles, because a journal is not public; storing the same RFC 6962 hashes means tiles could be produced later for a witness or a monitor the organization chooses.

*Considered: store only the leaves and compute nodes when asked.* A proof for an early entry needs the hash of half the tree; reading a million leaves to answer one request is not acceptable.

**The worker.** A fenced job (`apps/workers/src/journal-checkpoints.ts`), leased per organization like the periodic pass of notices, on a row of `journal_trees`. One pass, in one transaction:

1. Locks its own `journal_trees` row and checks the lease, as every queue worker does first, then reads the organization's requests for a checkpoint, without locking them.
2. Reads, in **one statement**, the entries whose stream position is beyond the last leaf of their stream, ordered by stream id (byte order) and sequence, at most 2,000. An entry n+1 of a stream can only commit after entry n has (the writer of n+1 waited for the stream's row), so one statement's snapshot never holds a gap.
3. Checks each before it becomes a leaf: its sequence is the stream's last leaf plus one, its `previous_hash` is that leaf's entry hash (or `''` at 1), its entry hash recomputes from the framed fields, and its envelope digest recomputes from `immutable_envelope`. A stream that fails is left out of the tree from that entry on and a row is written to `journal_tree_problems`, once; later passes leave that stream out, and the other streams go on.
4. Inserts the leaves and the nodes they complete.
5. If a checkpoint is due (section 2) and the pass took in every entry it found (one that stopped at 2,000 runs again first), computes the root, checks the tree against the last checkpoint it signed (the count has not shrunk, and the stored nodes still give that checkpoint's root at its count), signs, inserts the checkpoint and its sending rows, and deletes the requests it read at its start. The stored nodes are what is checked: a leaf changed beneath a stored node is found by the check command (section 8), and no proof is ever given that would not verify. If the check fails, or `LEDGER_CHECKPOINT_ORIGIN` is no longer the name the journal's last checkpoint was signed under, it signs nothing and writes a problem row. This is the rule the checkpoint format itself states: a log does not sign a checkpoint inconsistent with one it signed before.
6. Checks its lease again and commits. A worker that lost its lease commits nothing; a second worker racing it is also stopped by the unique leaf index.

A pass that took 2,000 entries runs again at once, so a journal that existed before the key was configured is taken in over a few minutes, in batches. Its first checkpoint covers everything recorded until then and shows only that it existed by that day.

Finding the streams with new entries reads one row per stream of the organization. At 100,000 streams that is a fraction of a second, once per pass. *Considered: use `outbox` as the queue*, since `appendEvent` already writes a row there for every entry and nothing reads it; the pass would then cost only the new entries. It needs `DELETE` on a foundation table for the workers' role and turns an unused table into one a queue depends on. It is the change to make if the scan is ever measured as a cost.

**Without a signing key the job does not run**: no leaves, no nodes, no checkpoints.

**Locks** (`lock-order.md`): the pass takes group 8, its own `journal_trees` row, and nothing else. It reads `streams` and `journal_events` without locks, so it never waits for a writer holding a stream's row and no writer waits for it. Its inserts into `journal_leaves` take `FOR KEY SHARE` on the journal entry each names; nothing locks a journal entry for update. A command that makes an export inserts one row into `journal_checkpoint_requests` after its own writes, like any queue row; a request that commits while a pass runs is not among those the pass read, so it is still there for the next one. The sending job locks its own `journal_checkpoint_deliveries` row and inserts an attempt, as `sendLeasedNotice` does. No command takes a lock in a new place, so no ordering test is needed; the build adds the pass to the table of worker jobs.

### 2. The checkpoint

**Decision.** A checkpoint is a C2SP `tlog-checkpoint`: a signed note of three lines, signed by the deployment's Ed25519 key, with the deployment's own time-stamped cosignature beside it.

```text
ledger.example.org/journal/5f3a9c0e7b2d4a61
1204
3q2+7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=

— ledger.example.org/journal/5f3a9c0e7b2d4a61 <base64 of key id and signature>
— ledger.example.org/clock <base64 of key id, time and signature>
```

- **Line 1, the origin**: `<LEDGER_CHECKPOINT_ORIGIN>/journal/<journal id>`. `LEDGER_CHECKPOINT_ORIGIN` is a name the deployment chooses once and never changes, in the form of an address without a scheme (`ledger.example.org`); nothing fetches it. The journal id is 16 lowercase hexadecimal characters taken from a random UUID when the organization's tree is made (`gen_random_uuid()`, built into PostgreSQL), unique in the deployment and kept in `journal_trees`.
- **Line 2**: the number of entries in the tree, in decimal. This is the organization's journal position.
- **Line 3**: the root hash, base64.
- **First signature line**: Ed25519 (RFC 8032) over the three lines, signature type `0x01`, the log's own signature that `tlog-checkpoint` requires. The key name is the origin.
- **Second signature line**: a `cosignature/v1` made with the deployment's one key, signature type `0x04`: Ed25519 over `cosignature/v1`, a line `time <seconds since 1970>`, and the three lines; the eight-byte time travels in the signature line. Its key name is its own, `<LEDGER_CHECKPOINT_ORIGIN>/clock`, never the journal's origin, so that no tool takes the deployment's statement of time for the log's own signature or for an independent witness. As the format defines a cosignature, it states that this is the largest tree, consistent with every earlier one, that the signer has seen as of that time. That is the checkpoint's time, signed. **This "witness" is the deployment itself. It adds no independence, only a signed time**: the verifier's result, the keys page and the guide say so in those words. A later checkpoint never states an earlier time than the one before it.

**Why not the organization's id in the origin.** An organization's id is `tenant-` and, unless `--id` was given, a slug of its name (`organizationId` in `apps/api/src/organization-setup.ts`): `tenant-example-ridge-survey`. A checkpoint is meant to leave the deployment, to a webhook, a file and later perhaps a witness, and should not carry the organization's name in words to whoever holds it. The link from a checkpoint to its organization is not lost: every leaf is an entry hash that covers the tenant id, and every proof document names the organization.

**Why the time is a cosignature and not a fourth line.** `tlog-checkpoint` allows extension lines after the root and advises against them: monitors do not check them and the newer cosignature types do not sign them. A checkpoint without a signed time would leave the deployment's claim of "when" in an unsigned wrapper that a holder could change. The cosignature is the format's own way to state a time, it is what a witness would add later, and tools that read checkpoints already skip signature lines they have no key for. The cost is one key under two signature types, which the signed-note format advises against; the two key names differ, the two key ids differ (the name and the type are hashed into the id), and the two signed messages cannot be confused, since one begins with the fixed line `cosignature/v1` and the other with an origin that begins with the deployment's name and can hold no line break.

*Considered: Ledger's own canonical JSON, signed.* Simpler to describe in Ledger's terms, read by no existing tool and no witness.

**When one is made**, for each organization:

- when its tree has grown and its last checkpoint is at least `LEDGER_CHECKPOINT_MINUTES` old (60 unless set);
- when an export asked for one, entries were appended since the last, and the last is at least a minute old (an export whose entries the last checkpoint already covers needs no new one);
- once a day when nothing was appended. The three lines are then the same and the time is new: it states that the journal still had that many entries on that day, which is what bounds a later backdated entry.

**Stored** in `journal_checkpoints`, append-only, under row-level security: the tree's count, the root, the origin, the signed note exactly as signed, the signed time, the public key it was signed with, and what caused it (`interval`, `export` or `idle`). The API's role reads it; only the workers' role inserts.

### 3. The signing key

**Decision.** The key is the deployment's, one Ed25519 key for every organization on it, given as a setting and read by the workers.

| Setting | Read by | What it is |
| --- | --- | --- |
| `LEDGER_CHECKPOINT_KEY_FILE` | workers | Path of the private key, a PKCS#8 PEM file (`-----BEGIN PRIVATE KEY-----`) readable only by the workers. |
| `LEDGER_CHECKPOINT_KEY` | workers | Instead of the file, for a platform that only passes variables: the same key as one line, the base64 of its PKCS#8 DER. |
| `LEDGER_CHECKPOINT_ORIGIN` | API, workers | The deployment's name in every origin. Required with a key: the workers refuse to start with a key and no origin, and say so. |
| `LEDGER_CHECKPOINT_PUBLIC_KEY` | API | The current public key, for an API process that is not given the private key. Where the API is given the key settings (the image's one-container start gives both processes one file) it derives the public key and never signs. |
| `LEDGER_CHECKPOINT_RETIRED_KEYS` | API | Every public key the deployment signed with before, separated by commas. |
| `LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE` | workers | Only while a key is being replaced: the old private key, so that checkpoints carry both signatures (see Rotation). |
| `LEDGER_CHECKPOINT_MINUTES` | workers | The interval. Default 60. |

`pnpm checkpoint:key` prints a new key in both forms and its public key, and writes nothing. Node's own `crypto` makes, signs and verifies Ed25519; no dependency is added.

- **Its identifier.** Two, for two readers. In a checkpoint, the signed-note key id: the first four bytes of `SHA-256(key name || 0x0A || signature type || the 32-byte public key)`, where the key name is the origin, so it differs per organization and per signature type. For a person and for the settings, the SHA-256 of the 32-byte public key, in hex: it names the key itself.
- **How the public key is published.** `GET /v1/journal/keys`, without sign-in: the current key and every retired one, each as base64, as a PEM, and with its SHA-256; the same on a page that prints. It lists keys of the deployment and names no organization. An organization's journal panel shows the same keys, and its origin. The deployment guide's backup section tells the operator to print that page once and keep it with the backups, and after every rotation.
- **Where the published keys come from.** Settings, not the database. A list of keys in a table would let whoever can write the database add one.
- **Rotation.** Put the old public key into `LEDGER_CHECKPOINT_RETIRED_KEYS`, set the new private key, restart. For one day, or at least one checkpoint, also give the old private key as `LEDGER_CHECKPOINT_PREVIOUS_KEY_FILE`: checkpoints made meanwhile carry both keys' signatures on the same three lines, so a holder who trusts the old key has the old key's word for the new one. Old checkpoints keep verifying against the retired key for ever: each stored checkpoint names the key it was signed with, and the verifier takes several keys.
- **A key that leaked.** Rotate. A checkpoint signed by the old key and time-stamped before the leak is still good evidence; one that appears afterwards is not.
- **Later, a key service.** Signing is one function, `sign(bytes)`, behind which a service that signs Ed25519 can stand without changing a format.

**No key, said everywhere.** A deployment with no key makes no checkpoints, and never passes that over in silence: the journal panel, each export's panel, every export's manifest and a record production's index say `No checkpoint: this deployment has no signing key.`

The key is never a person's. A person's signature on a decision is the record of a re-authentication Ledger observed, as it is today, and nothing here changes it.

### 4. A time from outside

**Decision.** Off unless `LEDGER_TIMESTAMP_URL` names an RFC 3161 time-stamp authority. When set, a fenced worker asks it for a token over each checkpoint and keeps the answer as received.

- **What is stamped.** The SHA-256 of the signed note exactly as stored: the three lines, the blank line and the deployment's signature lines. So a token also shows that the deployment's signature existed by then.
- **SHA-256, not SHA-512.** Authorities accept it everywhere; everything else in Ledger is SHA-256; and the checkpoint's own strength is that of SHA-256, since the tree is built with it. A longer imprint over it would add nothing.
- **The request.** A `TimeStampReq` built by hand, about 70 bytes: version 1, the imprint, a random 64-bit nonce, and `certReq` true so that the token carries the authority's certificate. `POST`, `Content-Type: application/timestamp-query`, a 10-second limit, no redirect followed, at most 64 KiB of answer. `https` only outside `LEDGER_ENV=local`.
- **Before keeping it** the worker checks that the answer's status is granted, that the token's imprint is the digest it sent and that the nonce is its own. It keeps the whole answer (the `TimeStampResp`) byte for byte.
- **Failures.** The queue and the attempts are those of notices: a row in `journal_checkpoint_deliveries` leased by a worker, the call made outside any transaction, and one append-only row in `journal_checkpoint_attempts` per attempt, written only while the lease is still held, with the reason in Ledger's own words. After a failure it waits 1 minute, 5 minutes, 30 minutes, then 2 hours; the fifth failure is recorded as given up. Giving up on one checkpoint loses little: the next checkpoint's token covers everything the earlier one did.
- **What leaves the deployment.** The 32-byte digest, the nonce, and the fact of the request: the authority sees the deployment's address and how often it asks, which is once per checkpoint per organization. It sees no record, no organization and no count. The guide says so.
- **What the worker does not do.** It does not check the authority's signature or certificate. It keeps what it was sent; checking is for whoever relies on it, with trust anchors of their own choosing (section 6).

*Considered: stamp the root hash instead of the note.* The note is what a person keeps as a file, and `openssl ts -verify -data` wants the file.

### 5. Exports

**A fact that shapes this section: an export cannot carry a time-stamp of itself.** An export states the journal as it stood when it was made. The checkpoint that covers those positions, and the export's own issue, is signed after the export exists, and its token arrives later still. So the proof is a second, small document, and the export says inside itself where things stood when it was made.

**Decision 5a. Every export's issue is a journal entry.** Finding packets and record productions already are. The flight bundle, the organization review bundle and the safety export gain one: the event `export.issue` on the stream `export:<id>`, with the format, the manifest digest, the file's SHA-256 and its length, appended in the transaction that issues the export, after its content is read. With it one rule holds for every export: its exact digest is in the journal, so a proof that the issue entry is under a checkpoint shows that this file, with everything in it, existed by the checkpoint's time and was recorded by the deployment. For the safety export, which states no journal position at all, it is the only thing a checkpoint can cover.

*Considered: leave those three without an issue entry.* The two bundles would still have proofs for their stream heads; the safety export would have nothing. Recording an issue changes nothing a person signs and no decision.

**Decision 5b. What an export says inside itself.** Each manifest gains one field, `checkpoint`, with the same shape in every format:

- with no key: `{ "state": "none", "statement": "No checkpoint: this deployment has no signing key." }`
- with a key: `{ "state": "proof_follows", "origin": …, "publicKeySha256": …, "latest": <the latest signed note of the organization when the export was made, or null>, "statement": "A proof that this export is under a signed checkpoint is issued after it, as a separate file." }`

and the sentence about not being time-stamped or anchored in each format's limitations is replaced by one that says the file itself is not signed and that its proof, if the deployment signs checkpoints, is separate. A record production's `index.html` gains a section **Journal checkpoint** with the same statement and, when there is one, the latest note in full, its count and its signed time in the organization's zone and UTC.

Carrying the latest note serves section 7: every export handed to someone puts a signed checkpoint outside the deployment.

**This changes five formats, and each gets a new name.** Their manifests gain a field and a sentence of their fixed text changes: `ledger.finding-packet.3`, `ledger.record-production.2`, `ledger.flight-evidence.3`, `ledger.subject-evidence.3`, `ledger.sms-export.2`. The name changes because a file that has left the deployment cannot be changed in place: a verifier that took two shapes under one name could never tell a file made before the change from one whose statement was taken out. The verifier requires the field in the new versions: a file of a new version without it fails.

**Ledger keeps one version of each.** It issues the new version and its verifier reads the new version, and the code that issued and verified the versions they replace is removed, with the tests that pinned them: Ledger has no adopter yet, and its standing rule is one version of each shape. An export made by release 0.2.0 or earlier is checked with that release's verifier; this release's verifier refuses it and says so. The record of such an export stays listed and its file downloadable (the record tables still accept the earlier names), and asking for its journal proof is refused with the same sentence: it was made before Ledger signed checkpoints. The safety export's command also takes the three results the others have, so that `verified` there no longer covers a file checked against nothing.

*Considered: keep the earlier versions verifiable beside the new ones*, as version 1 of the finding packet was kept beside version 2. It doubles the verifier's code for files no known organization holds.

*Considered: leave the formats alone and put everything in the proof.* Then a deployment with no key issues exports that are silent about it, which is the one thing ruled out.

**Decision 5c. The proof document**, `ledger.journal-proof.1`, canonical JSON, made on request from what is stored and never stored itself:

- `tenantId`, the organization;
- `export`: the export's format, id and manifest digest;
- `checkpoint`: the signed note, and for convenience its count, root and signed time (the verifier reads them from the note);
- `issue`: the issue entry's canonical envelope, `previousHash`, `entryHash`, leaf index and inclusion proof (the hashes from the leaf to the root, as RFC 6962 orders them);
- `positions`: for each journal position the export states, the stream id, sequence, previous hash, envelope digest, entry hash, leaf index and inclusion proof. The two hashes let the verifier recompute the entry hash, and so see that it is of this organization, this stream and this sequence, without the entry's content. For the two bundles that is every stream's head at issue (at most 2,000); for a finding packet every entry it carries (at most 512); for a record production each stream head its manifest lists; for the safety export none;
- `notCovered`: any stated position that has no leaf with that entry hash, with the reason in words;
- `timestamps`: each token kept for the checkpoint, as the base64 of the authority's answer, with the authority's address and when it was received.

The checkpoint is the first one whose count covers the issue entry and every position. The read answers `state`, a `statement` in words and the `proof`: `ready` with the proof, `waiting` until that checkpoint exists, `none` on a deployment with no signing key. Each audit path is checked against the checkpoint's head before it is given, so a stored tree that no longer gives that head yields a refusal, never a proof that would fail. an export's issue asks for a checkpoint, so the wait is normally under a minute. Because the nodes and the checkpoints never change, the same export gets the same proof whenever it is asked for, with whatever tokens have arrived by then. It stays under 2 MiB: a bundle can only be made while the organization has at most 5,000 entries, so its 2,000 proofs are at most 13 hashes each, and a finding packet's 512 are about 20 each at a million entries.

It is read at `GET …/{id}/journal-proof` beside each export's own routes, with the capability the export needs. A link to a produced set (`shared-links.md`) does not open the proof yet: whoever made the link sends the proof with the public key, by the route the digest took. The export's panel shows where it stands: waiting for a checkpoint; under the checkpoint of so many entries signed at a time in the organization's zone; time-stamped by which authority and when, or not time-stamped because none is configured, or the authority did not answer and how often it was tried.

*Considered: sign the checkpoint inside the export's own transaction and put the proof in the file.* The API would hold the key, every export would take a per-organization lock, and the token would still have to come separately.

### 6. The verifier

**Decision.** The verifier checks the signature and the proofs itself. For a token it checks what only it can check, that the token is about this checkpoint and what time it states, and leaves the authority's signature and certificate chain to `openssl`, saying so.

New in `tools/verifier`, with no import beyond `node:crypto` and `node:fs`: `checkpoint.mjs` (the signed note, both signature types, RFC 6962 inclusion and consistency, the walk of a token) and `journal-options.mjs`, which reads the options below for every export's command. There is no command for a checkpoint alone: a checkpoint is checked beside an export, or against a database by `journal-check.mjs`. Every export's command gains:

- `--journal-proof FILE`: the proof document;
- `--checkpoint-key KEY_OR_FILE`, repeatable: a public key the checker obtained, as base64, a PEM file, or the text of the keys page;
- `--kept-checkpoint FILE`, repeatable, with `--consistency FILE`: a checkpoint the checker kept earlier and the consistency proof between it and the proof's checkpoint (`GET /v1/journal/consistency`);
- `--write-timestamp DIRECTORY`: writes the checkpoint and each token as files and prints the command that checks them.

With a proof and a key it checks, and names on failure:

| Code | The check |
| --- | --- |
| `packet_checkpoint`, `checkpoint_statement` | The export's manifest says where checkpoints stood, in one of the two statements' exact words (`packet_checkpoint` for a finding packet; `checkpoint_statement` for every other export). |
| `checkpoint_format` | The proof is the format; the note is three lines and its signature lines parse. |
| `checkpoint_signature`, `checkpoint_key` | The log signature verifies under a given key; the key id in the line is the one that key and the origin give. A checkpoint signed by another key fails here. |
| `checkpoint_issue` | The issue entry's envelope recomputes to its digest and entry hash, is of the export's organization, names the export's manifest digest, and its inclusion proof leads to the checkpoint's root. |
| `checkpoint_position` | Every position the export states is in the proof with the same sequence and entry hash; each entry hash recomputes from the organization, the stream id, the sequence, the previous hash and the envelope digest; and each inclusion proof leads to the root at its leaf index. A proof for another position, or for another entry at that position, fails here; so does a stated position the proof leaves out. A record production names its streams, and an entry hash covers a stream's id and not its name, so the names are reported as stated. |
| `checkpoint_consistency` | Each kept checkpoint verifies under a given key, is of the same origin, and the consistency proof shows the proof's checkpoint only added to it. A journal rebuilt after the kept checkpoint fails here. |
| `checkpoint_backdated` | An entry the export carries, whose leaf the proof gives, claims a time of receipt more than five minutes before the signed time of a kept checkpoint that does not cover that leaf. |
| `timestamp_imprint` | A token that could be read is about some other digest. |

**What `verified` means.** Today it means the manifest matched a digest the checker kept. It gains a second way: the manifest digest is named by the issue entry under a checkpoint that verifies with a key the checker gave. The result's `authenticity` says which, in one sentence, and a new `checkpoint` field gives the origin, the count, the signed time and that it is the deployment's own statement and not a witness, the key, how many positions were proved, each kept checkpoint and each time-stamp. The two bundles stop requiring a digest when a proof and a key are given. Exit codes do not change.

**The token: read, not trusted.** Node verifies Ed25519 and hashes. It has no reader for CMS, the container a token is. Two honest choices:

- *Read the whole token by hand and check the authority's signature too.* Node could do the arithmetic: `X509Certificate` reads the certificate the token carries and `crypto.verify` checks RSA and ECDSA. But a signature that verifies under a certificate found inside the token shows nothing until that certificate is traced to a root the checker trusts, with dates, key usage, constraints and revocation. That is path validation, the part most often got wrong, and writing it by hand in a tool whose worth is that it can be read in an afternoon would be the least trustworthy code in it. Doing the signature and skipping the chain would be worse than doing neither: it would look like a check.
- *Read only what binds the token to the checkpoint, and hand the rest to the standard tool.* This is the choice.

The walk accepts exactly this, and reports anything else as **not checked** with the reason, never as failed:

- at most 65,536 bytes; DER with definite lengths only; nesting no deeper than 16;
- `TimeStampResp`: a sequence of a status whose integer is 0 (granted) or 1 (granted with modifications), then the token;
- the token: `ContentInfo` with content type `1.2.840.113549.1.7.2` (signed data); inside, the encapsulated content of type `1.2.840.113549.1.9.16.1.4` (`TSTInfo`) as one primitive octet string. Certificates, revocation lists and signer information are stepped over unread;
- `TSTInfo`: version 1; the policy identifier; the message imprint with algorithm `2.16.840.1.101.3.4.2.1` (SHA-256, parameters absent or null) and 32 bytes; the serial number; the time, a `GeneralizedTime` ending in `Z`, with or without a fraction. Accuracy is read if present; the rest is stepped over.

It then checks that the 32 bytes are the SHA-256 of the signed note (`timestamp_imprint` if not), and reports the time, the serial number and the policy. It does not check the authority's signature, its certificate, the chain to a root, validity or revocation at that time, or whether the policy is one the checker accepts. With `--write-timestamp` it writes `checkpoint-1204.txt` and `checkpoint-1204.tsr` and prints:

```sh
openssl ts -verify -in checkpoint-1204.tsr -data checkpoint-1204.txt -CAfile AUTHORITY-ROOT.pem
```

where the root certificate is the one the authority publishes and the checker chose to trust (`-untrusted` names intermediate certificates the token does not carry).

**What `notChecked` says afterwards.** The line about journal positions in `record-production.mjs` and the line about journal membership in `finding-packet.mjs` go when a proof and a key are given, and every verifier gains a `notChecked` list. What it holds depends on what the checker brought:

- no proof: "No journal proof was given: nothing shows that this export or its journal positions are under a checkpoint the deployment signed, or when its records existed."
- a proof and no key: "No public key was given: the proofs lead to the checkpoint's head, but nothing shows who signed it."
- always, with a proof: "That this is the only history the deployment signed. A checkpoint is one signed statement; whoever holds the key can sign another. Comparing it with checkpoints kept at other times or by other people shows a rewrite, and `--kept-checkpoint` does that for the ones you hold."
- with a token: "The time-stamp authority's own signature and certificate. The token is about this checkpoint and states the time shown; run the printed `openssl` command with a root certificate you trust."
- with no token: "A time from outside the deployment: the signed time is the deployment's own."
- always: "That the public key is the deployment's: it is the key you gave."

The lines about completeness, the truth of values and the evaluator's logic stay as they are.

### 7. Keeping checkpoints outside

A checkpoint binds the deployment only once someone else holds it. Four ways, each cheap:

- **In every export.** The manifest's `checkpoint.latest`, and for a record production a section of its index. Whatever goes to an inspector takes a signed checkpoint with it.
- **To the organization's webhook.** When an administrator ticks **Send checkpoints too** on the webhook's panel (off unless ticked: a receiver built for notices should not start getting something else), each checkpoint is one `POST` of `{ "version": "ledger.checkpoint.1", "id", "organization": { "id", "name" }, "origin", "treeSize", "rootHash", "signedAt", "note", "publicKey" }`, signed with the same headers as a notice (`Ledger-Timestamp`, `Ledger-Signature`). It goes through `journal_checkpoint_deliveries` with the attempts and waits of section 4.
- **As a file.** The journal panel (**Records**, **Produced records**, **Journal checkpoints**) says where the checkpoints stand, shows any refusal, and lists the newest checkpoints with their counts, signed times, where each time-stamp and webhook post stands, and each as a file: the note as text, and the same with its tokens as JSON (`GET /v1/journal`, `/v1/journal/checkpoints`, `/v1/journal/checkpoints/{id}`).
- **By a command that also checks.** `pnpm ledger checkpoints save --folder FOLDER` downloads every checkpoint made since the newest one in the folder, with tokens. Before it saves one it verifies its signature against `keys.txt` in the folder (saved once by `pnpm ledger checkpoints key`, which will not drop a key that was there) and asks the API for the consistency proof from the one before; a checkpoint that does not extend the last one saved is not saved, nor any after it, and the command says so and exits 1. Nothing already in the folder is ever changed. Run this way the operator's own folder is a witness.

**What an operator does each week.** Once, at the start: run `pnpm ledger checkpoints key --folder FOLDER` to put the public key file in a folder the Ledger server cannot write, such as a folder on another computer or a shared drive under a different account, and print the keys page for the binder that holds the backup notes. Then every week, from a computer that is not the Ledger server: run `pnpm ledger checkpoints save --folder FOLDER`. It prints one line: how many checkpoints it saved, the newest one's count and time, and `consistent`. If it prints anything else, stop: delete and replace nothing in the folder, and ask whoever looks after the server what changed. Once a month, or before records go to an inspector, the person who looks after the server runs the check of section 8 against that folder. Nothing in the folder is secret.

### 8. Checking a journal against kept checkpoints

`tools/verifier/journal-check.mjs`, in the shape of `infra/verify-deployment/journal-chain.mjs`: it prints a query, the operator runs it with the owner connection, and the command reads what `psql` prints together with the kept folder.

```sh
psql "$DATABASE_ADMIN_URL" -At -c "$(node tools/verifier/journal-check.mjs --query)" \
  | node tools/verifier/journal-check.mjs --kept FOLDER --checkpoint-key FOLDER/keys.txt
```

For each organization it:

1. recomputes every stream's chain from the kept envelopes, as `journal-chain.mjs` does (`journal_chain`: an entry changed where it lies fails here, and is named);
2. checks that every leaf names an entry that exists with that entry hash, that each stream's leaves run from 1 without a gap, and that every entry received more than five minutes before the newest stored checkpoint was signed is a leaf (`journal_leaf`, `journal_uncounted`);
3. rebuilds the tree from the leaves alone and compares its root at each count with every checkpoint stored in the database and every checkpoint in the folder, after checking each one's signature (`checkpoint_format`, `checkpoint_signature` or `checkpoint_key` for a checkpoint that is not one or was signed by another key; `checkpoint_origin` and `checkpoint_journal_mismatch` for a checkpoint of another journal; `journal_shorter` when the tree holds fewer entries than a checkpoint counts; `journal_head` when the entries no longer give a checkpoint's head);
4. checks each kept token's imprint (`timestamp_imprint`);
5. reports the first entry whose time of receipt is more than five minutes earlier than the signed time of a checkpoint that does not cover it (`journal_backdated`).

With nothing to read it fails with `journal_empty`, which usually means the query was not run with the owner connection.

It prints one line of JSON: `verified` with the counts, or `failed` with the **first disagreement**. Where a leaf and its entry differ, that is the exact entry: the organization, the stream's name, the sequence and the leaf index. Where only a root differs, a root cannot say which leaf changed, so it is a range: after the count of the last **kept** checkpoint that still matches, up to the count of the first checkpoint, kept or stored, that does not. Only a kept checkpoint bounds a change from below, because a stored one that still matches may have been signed again over the changed journal by whoever holds the key. What the stored checkpoints say is reported beside it, with that condition: where the key was not misused they narrow the range to the entries between two checkpoints, an hour of them. It exits 1 on any disagreement, and says in words when the journal holds fewer entries than a kept checkpoint counts.

*Considered: a check through the API.* The API would be asked to vouch for the database it reads; the point of the command is to read the rows.

## What this still does not show

- **That everything was recorded.** A checkpoint covers what is in the journal. An event nobody entered is in no tree.
- **That a value is true**, or that any requirement is met. As before, these are the records as the organization kept them.
- **That the deployment showed everyone the same journal.** Someone with the key and the database can keep two histories and show each to a different person. Each verifies. Only two holders comparing what they hold, or a witness, shows it.
- **Anything about entries newer than the last checkpoint that left the deployment.** Between checkpoints held outside, the tail can be rewritten by whoever has the key and the database. An hourly checkpoint that nobody saves for a month leaves a month.
- **When something happened, or that it did not exist earlier.** A token shows that an entry existed by a time. The first checkpoint of a journal that existed before the key was configured covers years of entries and dates them all to that day.
- **More about time than the authority is worth.** Without `LEDGER_TIMESTAMP_URL` every time is the deployment's own clock, signed. With it, the time is the authority's, and its signature is checked by `openssl`, not by Ledger.
- **A restore from a backup, told apart from a rewrite.** After a restore to an earlier day, checkpoints saved since then count entries the journal no longer holds, and the check says so. That is correct: those entries are gone. The operator writes down why.
- **The screens and the original files.** A checkpoint covers journal entries. It does not cover the views built from them, and it covers an original file only as far as an entry names its digest.
- **That the public key is the right one**, unless the checker got it before they needed it and from somewhere other than the party they are checking.

## What could follow

- **Witnesses.** A witness keeps the last checkpoint it saw for an origin and cosigns a new one only when given a consistency proof from it (C2SP `tlog-witness`: a `POST` of the old count, the proof lines and the checkpoint; the answer is a cosignature line). Everything a witness needs is here: an origin, signed notes, consistency proofs. A program owner's Ledger could witness the operators it follows, and that closes the split-view gap for them. The cosignature lines would be stored beside the checkpoint, not in the time-stamped bytes.
- **A person's own key or passkey for signatures.** A decision's signature could carry an assertion made by the signer's own authenticator over the digest of what they signed, which the verifier could check without trusting the deployment. It is a different key with a different owner and a different format; it would sit beside the checkpoint, and the checkpoint would show when it was recorded.
- **Write-once storage for originals.** A bucket with object lock, or a folder on write-once media, keeps the bytes whose digests the journal already holds from being replaced or removed. With it a checkpoint would cover an original fully: the entry names the digest, and the store keeps the bytes that match.
- **The signer's own memory outside the database.** The worker could keep its last signed checkpoint in object storage and refuse to sign a tree that does not extend it. A database administrator without the object store could then no longer have a rewrite signed by deleting rows. It needs a stated way to go on after a real restore, which is why it is not in this build.

## Build plan

In this order; each step leaves the tests passing.

**1. The migration, `0094_journal_checkpoints.sql`.** Eight tables, each with `tenant_id`, row-level security enabled and the `tenant_scope` policy written as in `0090_notices.sql`:

| Table | Holds | Changes allowed |
| --- | --- | --- |
| `journal_trees` | One row per organization: its journal id, when its next pass is due (`available_at`), from when a pass an export asked for may run (`asked_from`), and the pass's lease (`generation`, `lease_owner`, `lease_until`) | The workers update the lease columns; the journal id never changes (trigger) |
| `journal_checkpoint_requests` | One row per export that asked for a checkpoint | Inserted by the API's role, deleted by the workers once served |
| `journal_leaves` | The order: leaf index, entry, stream position, entry hash | Insert only (`ledger_forbid_history_mutation`) |
| `journal_tree_nodes` | Complete subtree hashes | Insert only |
| `journal_checkpoints` | Signed notes with count, root, origin, signed time, public key, what caused it | Insert only |
| `journal_checkpoint_deliveries` | The sending queue: one row per checkpoint and channel (`timestamp`, `webhook`) | The workers update state and lease |
| `journal_checkpoint_attempts` | Each attempt: when, outcome, reason, and for a kept token the authority's answer as bytes | Insert only |
| `journal_tree_problems` | Each refusal to add a stream's entries or to sign, once per cause | Insert only |

The API's role gets `SELECT` on all of them and `INSERT` on the requests only. The workers' role, which inherits the API's, gets the inserts and the lease updates. Two lease functions, `ledger_lease_journal_trees` (which also makes the row, and its journal id, for an organization that has none) and `ledger_lease_checkpoint_deliveries`, are security definers written like `ledger_lease_notice_schedules` and `ledger_lease_notices`, executable by the workers only. The migration also adds `checkpoints boolean NOT NULL DEFAULT false` to `notice_webhooks`, with the column grants that table uses, and widens the `format` checks of `finding_packet_records`, `record_productions`, `export_records` and `sms_exports` to the new versions, as `0064_finding_packet_v2.sql` did. A database made before it needs no recreation.

**2. The tree and the note, shared.** `packages/integrity/src/merkle.ts` (leaf and node hashes, root from a range of nodes, inclusion and consistency proofs, and their verification) and `signed-note.ts` (note text, key ids, both signature types). Unit tests against the published RFC 6962 test vectors and the signed-note specification's examples, and against a slow reference that rebuilds the tree from leaves for every size up to a few hundred.

**3. The worker.** `apps/workers/src/journal-checkpoints.ts` (the pass, the sending of tokens and webhook posts), the time-stamp request in `packages/domain/src/journal-timestamps.ts`, two queue names in `work-metrics.ts`, the settings read in `runtime.ts`, and `pnpm checkpoint:key`.

**4. The reads.** `packages/domain/src/journal-checkpoints.ts` and `apps/api/src/journal-routes.ts`: the keys page (added to the routes that need no sign-in), the checkpoints list and one checkpoint, the consistency proof, and the proof for an export. Contracts in `packages/contracts/src/journal-checkpoints.ts`; `pnpm generate:client`.

**5. The exports.** **Each of these changes an export's format:**

- `ledger.finding-packet.3`: the `checkpoint` field and the reworded limitation; asks for a checkpoint.
- `ledger.record-production.2`: the same, and the **Journal checkpoint** section of `index.html`.
- `ledger.flight-evidence.3`, `ledger.subject-evidence.3`, `ledger.sms-export.2`: the same, and the new `export.issue` entry. The build confirms that an event type no projection handles passes through `projectEvent` as `record-production.produce` does.

Each export module lists the positions its file states, which the proof read calls. For the two bundles they are read from the retained file itself, the `streams` section of its bytes, checked against the record's SHA-256 first: the proof is of what the file says, and the issue entry stays small. `packages/evidence/src/export-issue.ts` holds what the three share.

**What `projectEvent` does with `export.issue`, confirmed in the code.** The projector (`packages/projections/src/index.ts`) has no branch for the type. An entry of a type it does not know falls to its last two branches: one for an entry that has a receipt, which a command's entry never has, and one for an entry whose payload has a field `flightId`, which it takes for a flight's own event and writes to that flight's timeline. So the issue entry's payload names no flight in a field of that name: it carries `kind`, `exportId`, `format`, `manifestDigest`, `sha256` and `byteLength` and nothing else, and the projector advances the stream's offset and does nothing more. No line was added to the projector. A test issues a flight bundle and shows the flight's revision and timeline unchanged after the entry is projected.

**The entry's id is the export's id**, as a record production's is, so the proof read finds it from the record alone and no table gains a column. An export issued under an earlier name has no such entry, and asking for its proof answers 409 `export_format_earlier`.

**A later bundle carries earlier issue entries.** The two bundles hold every stream of the organization, so each one made adds a stream of one entry to those after it, as every finding packet and record production already did. The entry of the bundle being made is not in it: it is appended after the content is read.

**The two bundles still need the digest kept apart.** Their verifier refused to run without it before (`anchor_required`) and still does; the proof adds the checkpoint beside it. The safety export, like the finding packet and the record production, is `verified` by either: the digest, or the proof under a public key.

The demonstration's recordings hold no exported packet: the only export request in `apps/web/src/autopilot/tapes` is a list of finding packets in `rules.json`, which is empty. They are affected only if a screen a scene opens sends a new request. The export panels therefore read the checkpoint line only for a packet that exists; if that cannot be kept, the `rules` scene is recorded again.

**6. The verifier.** `checkpoint.mjs`, `journal-options.mjs`, `journal-check.mjs`; the new version of each format in place of the one it replaces in its verifier; the new options on each command. Nothing under `evidence-cut.1.mjs` is touched.

**7. The screens and the client.** The journal panel, the line on each export's panel, the tick on the webhook's panel; `pnpm ledger checkpoints key` and `save`.

**8. Tests, and where they go.**

- Integration, `tests/integration/journal-checkpoints.integration.test.ts`: two organizations appending at once get two trees, and neither can read the other's leaves, nodes, checkpoints or proofs through any route or as the other's role; every insert-only table refuses update and delete; a worker that lost its lease commits no leaf and no checkpoint; a second pass adds nothing twice; an export gets its proof after one pass; a stream rewritten with the owner connection is refused and reported; a tree whose leaves were changed is not signed.
- Unit, `tests/unit/journal-proof-verifier.test.ts`, with the verifier copied into an empty folder as `verifyOffline` does: a good export of each format; an altered entry; a checkpoint from another key; a proof for the wrong position; a journal rebuilt after a kept checkpoint; an export altered after issue; a missing proof and a missing key, each with its `notChecked` line.
- The time-stamp path, `tests/unit/journal-timestamp.test.ts` and an integration test: a stand-in authority built in the test, which answers a `TimeStampReq` with a structurally complete `TimeStampResp` made by a small DER writer in the test; the worker keeps a good answer, records and retries a refusal, a wrong imprint and a wrong nonce; the verifier reads the kept token, fails one about another digest, and reports an unreadable one as not checked. Where `openssl` is on the machine, a second stand-in made with `openssl ts -reply` is checked end to end with the printed command; where it is not, that test skips and says why.
- Browser, `tests/browser/journal-checkpoints.spec.ts`: the panel with and without a key.

**9. Documents.** `docs/guides/verify-an-export.md` (the proof, the options, the new codes, "What it cannot show" rewritten from the lists above); `docs/guides/deploy.md` (the settings table, a section **Journal checkpoints** with what leaves the deployment, the weekly paragraph, the public keys in **Backups and restoring**, and what a restore does to kept checkpoints); `README.md` (the journal sentence made exact, the feature, and under "Open work" what is still not shown); `tools/verifier/README.md`; `docs/design/lock-order.md` (the worker job and the request row), `notices.md` (the webhook's second kind of call), `record-productions.md` and `finding-packets.md` (the new versions); `CHANGELOG.md`.

**Cost and risk.** About 25 new files and 35 changed, most of the changed ones in step 5. The risk is in three places. The format versions touch every export and every strict verifier at once; the earlier versions are left alone to keep that contained. The tree and proof code must be exactly RFC 6962, which the published vectors and the slow reference test. And the pass reads the journal while it is being written; the one-statement read and the per-stream checks in step 3 of the pass are what make that safe, and the integration test appends from two connections while a pass runs. If a smaller first build is wanted, steps 1 to 4 with finding packets and record productions alone give an inspector's file its proof; the two bundles and the safety export can follow without another migration.
