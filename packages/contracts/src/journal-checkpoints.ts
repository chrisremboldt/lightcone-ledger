import { Type, type Static } from '@sinclair/typebox';

/**
 * Signed checkpoints of an organization's journal (docs/design/journal-checkpoints.md): what an export says inside
 * itself about them, the proof issued beside an export, and what the deployment's reads return.
 */
export const JOURNAL_PROOF_FORMAT = 'ledger.journal-proof.1';
/** Where the deployment's public keys are read without signing in. */
export const JOURNAL_KEYS_PATH = '/v1/journal/keys';
/** What a deployment with no signing key says, on its screens and in every export. */
export const NO_CHECKPOINT_STATEMENT = 'No checkpoint: this deployment has no signing key.';
/** What an export of a deployment that signs checkpoints says about its own proof. */
export const PROOF_FOLLOWS_STATEMENT =
  'A proof that this export is under a signed checkpoint is issued after it, as a separate file.';
/** The most journal positions one proof covers. */
export const JOURNAL_PROOF_MAX_POSITIONS = 2048;

const S = Type.String();
const Closed = { additionalProperties: false } as const;
const Id = Type.String({ minLength: 1, maxLength: 200 });
const Digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const Hash64 = Type.String({ pattern: '^[A-Za-z0-9+/]{43}=$', description: 'A SHA-256 hash in base64.' });
const Count = Type.String({ pattern: '^(?:0|[1-9][0-9]{0,15})$', description: 'A count, in decimal.' });
const Time = Type.String({ format: 'date-time' });
const Note = Type.String({
  minLength: 1,
  maxLength: 4000,
  description: 'A signed checkpoint exactly as signed: three lines, an empty line and its signature lines.',
});

export const CheckpointStatementSchema = Type.Union(
  [
    Type.Object({ state: Type.Literal('none'), statement: Type.Literal(NO_CHECKPOINT_STATEMENT) }, Closed),
    Type.Object(
      {
        state: Type.Literal('proof_follows'),
        origin: Type.Union([Type.String({ minLength: 1, maxLength: 255 }), Type.Null()], {
          description: 'The name the organization’s journal goes by in its checkpoints; null before its first pass.',
        }),
        publicKeySha256: Digest,
        latest: Type.Union([Note, Type.Null()], {
          description: 'The latest signed checkpoint of the organization when the export was made.',
        }),
        statement: Type.Literal(PROOF_FOLLOWS_STATEMENT),
      },
      Closed,
    ),
  ],
  {
    description:
      'Where the journal’s checkpoints stood when the export was made. An export of a deployment with no signing key says so.',
  },
);
export type CheckpointStatement = Static<typeof CheckpointStatementSchema>;

const Inclusion = Type.Array(Hash64, { maxItems: 63, description: 'The audit path from the leaf to the root.' });
const Position = Type.Object(
  {
    streamId: Id,
    sequence: Count,
    previousHash: Type.String({ pattern: '^(?:[a-f0-9]{64})?$' }),
    envelopeDigest: Digest,
    entryHash: Digest,
    leafIndex: Count,
    inclusion: Inclusion,
  },
  Closed,
);
export const JournalProofSchema = Type.Object(
  {
    format: Type.Literal(JOURNAL_PROOF_FORMAT),
    tenantId: Id,
    export: Type.Object({ format: S, id: Id, manifestDigest: Digest }, Closed),
    checkpoint: Type.Object({ note: Note, treeSize: Count, rootHash: Hash64, signedAt: Time }, Closed),
    issue: Type.Union([
      Type.Object(
        {
          canonicalEnvelope: Type.String({ maxLength: 262144 }),
          previousHash: Type.String({ pattern: '^(?:[a-f0-9]{64})?$' }),
          entryHash: Digest,
          leafIndex: Count,
          inclusion: Inclusion,
        },
        Closed,
      ),
      Type.Null(),
    ]),
    positions: Type.Array(Position, { maxItems: JOURNAL_PROOF_MAX_POSITIONS }),
    notCovered: Type.Array(
      Type.Object(
        { streamId: Id, sequence: Count, entryHash: Digest, reason: Type.String({ minLength: 1, maxLength: 300 }) },
        Closed,
      ),
      { maxItems: JOURNAL_PROOF_MAX_POSITIONS },
    ),
    timestamps: Type.Array(
      Type.Object(
        {
          authority: Type.String({ minLength: 1, maxLength: 2000 }),
          receivedAt: Time,
          responseBase64: Type.String({ maxLength: 87384, description: 'The authority’s answer, byte for byte.' }),
        },
        Closed,
      ),
      { maxItems: 8 },
    ),
  },
  {
    ...Closed,
    description:
      'The proof issued beside an export: the signed checkpoint that covers it, the journal entry that records its issue, each journal position it states, and any time-stamp kept for the checkpoint.',
  },
);
export type JournalProof = Static<typeof JournalProofSchema>;

const Timestamp = Type.Object(
  {
    state: Type.Union(
      [Type.Literal('kept'), Type.Literal('waiting'), Type.Literal('given_up'), Type.Literal('not_asked')],
      {
        description:
          'kept: an authority’s token is kept. waiting: one was asked for and has not been kept yet. given_up: asking failed five times. not_asked: no time-stamp authority was configured when the checkpoint was signed.',
      },
    ),
    statement: Type.String({
      description: 'The same in words, with the authority and the time it stated, or why not.',
    }),
    authority: Type.Union([S, Type.Null()]),
    time: Type.Union([Time, Type.Null()], {
      description: 'The time the authority’s token states. Ledger does not check the token’s signature.',
    }),
    attempts: Type.Integer({ minimum: 0, maximum: 5 }),
  },
  Closed,
);
export type JournalTimestampState = Static<typeof Timestamp>;

export const JournalProofResponseSchema = Type.Object(
  {
    state: Type.Union([Type.Literal('ready'), Type.Literal('waiting'), Type.Literal('none')], {
      description:
        'ready: the proof is given. waiting: no checkpoint covers the export yet. none: this deployment has no signing key.',
    }),
    statement: Type.String({ description: 'Where the proof stands, in words.' }),
    proof: Type.Union([JournalProofSchema, Type.Null()]),
    timestamp: Type.Union([Timestamp, Type.Null()], {
      description: 'Where the time-stamp of the proof’s checkpoint stands; null until the proof is ready.',
    }),
    requestId: S,
  },
  Closed,
);
export type JournalProofResponse = Static<typeof JournalProofResponseSchema>;

const PublicKey = Type.Object(
  {
    publicKey: Type.String({ pattern: '^[A-Za-z0-9+/]{43}=$', description: 'The 32-byte Ed25519 public key, base64.' }),
    sha256: Digest,
    pem: S,
    state: Type.Union([Type.Literal('current'), Type.Literal('retired')]),
  },
  Closed,
);
export const JournalKeysResponseSchema = Type.Object(
  {
    statement: S,
    origin: Type.Union([S, Type.Null()], {
      description:
        'The deployment’s name in every checkpoint’s origin, and before /clock in the name its time is signed under.',
    }),
    keys: Type.Array(PublicKey, { maxItems: 64 }),
  },
  {
    ...Closed,
    description:
      'The public keys this deployment signs its journal checkpoints with, now and before. It names no organization.',
  },
);
export type JournalKeysResponse = Static<typeof JournalKeysResponseSchema>;

export const JournalConsistencyQuerySchema = Type.Object(
  {
    first: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    second: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  },
  Closed,
);
export type JournalConsistencyQuery = Static<typeof JournalConsistencyQuerySchema>;
export const JournalConsistencyResponseSchema = Type.Object(
  {
    origin: S,
    first: Count,
    second: Count,
    proof: Type.Array(Hash64, { maxItems: 63 }),
    requestId: S,
  },
  {
    ...Closed,
    description:
      'The RFC 6962 consistency proof between two sizes of the organization’s journal tree: the hashes that show the larger tree only added to the smaller.',
  },
);
export type JournalConsistencyResponse = Static<typeof JournalConsistencyResponseSchema>;

const Token = Type.Object(
  {
    authority: Type.String({ minLength: 1, maxLength: 2000 }),
    receivedAt: Time,
    responseBase64: Type.String({ maxLength: 87384, description: 'The authority’s answer, byte for byte.' }),
  },
  Closed,
);
export const JournalCheckpointSchema = Type.Object(
  {
    version: Type.Literal('ledger.checkpoint.1'),
    id: Id,
    origin: Type.String({ minLength: 1, maxLength: 255 }),
    treeSize: Count,
    rootHash: Hash64,
    signedAt: Type.String({
      format: 'date-time',
      description: 'The time the deployment stated and signed: its own statement, not a witness.',
    }),
    cause: Type.Union([Type.Literal('interval'), Type.Literal('export'), Type.Literal('idle')]),
    note: Note,
    publicKeySha256: Digest,
    timestamp: Timestamp,
    webhook: Type.Object(
      {
        state: Type.Union([
          Type.Literal('sent'),
          Type.Literal('waiting'),
          Type.Literal('given_up'),
          Type.Literal('not_asked'),
        ]),
        statement: S,
        attempts: Type.Integer({ minimum: 0, maximum: 5 }),
      },
      Closed,
    ),
    tokens: Type.Array(Token, {
      maxItems: 8,
      description: 'Each time-stamp token kept for the checkpoint. Given when one checkpoint is read; empty in a list.',
    }),
  },
  {
    ...Closed,
    description:
      'A signed checkpoint of the organization’s journal, as a file to keep somewhere the deployment cannot write.',
  },
);
export type JournalCheckpoint = Static<typeof JournalCheckpointSchema>;

export const JournalCheckpointParamsSchema = Type.Object({ id: Id }, Closed);
export type JournalCheckpointParams = Static<typeof JournalCheckpointParamsSchema>;
export const JOURNAL_CHECKPOINT_PAGE_LIMIT = 100;
export const JournalCheckpointQuerySchema = Type.Object(
  {
    since: Type.Optional(
      Type.String({
        format: 'date-time',
        description: 'Only checkpoints signed at or after this time, oldest first, each with its time-stamp tokens.',
      }),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: JOURNAL_CHECKPOINT_PAGE_LIMIT })),
  },
  {
    ...Closed,
    description: 'Without since: the newest checkpoints first. With since: those signed at or after it, oldest first.',
  },
);
export type JournalCheckpointQuery = Static<typeof JournalCheckpointQuerySchema>;
export const JournalCheckpointListResponseSchema = Type.Object(
  {
    checkpoints: Type.Array(JournalCheckpointSchema, { maxItems: JOURNAL_CHECKPOINT_PAGE_LIMIT }),
    hasMore: Type.Boolean(),
    requestId: S,
  },
  Closed,
);
export type JournalCheckpointListResponse = Static<typeof JournalCheckpointListResponseSchema>;
export const JournalCheckpointResponseSchema = Type.Object(
  { checkpoint: JournalCheckpointSchema, requestId: S },
  Closed,
);
export type JournalCheckpointResponse = Static<typeof JournalCheckpointResponseSchema>;

export const JournalStatusResponseSchema = Type.Object(
  {
    signing: Type.Boolean({ description: 'Whether this deployment signs checkpoints.' }),
    statement: Type.String({ description: 'Where the organization’s checkpoints stand, in words.' }),
    origin: Type.Union([S, Type.Null()], {
      description: 'The name the organization’s journal goes by in its checkpoints.',
    }),
    publicKeySha256: Type.Union([Digest, Type.Null()]),
    entries: Count,
    latest: Type.Union([JournalCheckpointSchema, Type.Null()]),
    problems: Type.Array(
      Type.Object(
        {
          kind: Type.Union([Type.Literal('stream'), Type.Literal('tree'), Type.Literal('origin')]),
          foundAt: Time,
          statement: S,
        },
        Closed,
      ),
      { maxItems: 50, description: 'Each refusal to add a stream’s entries to the tree, or to sign, newest first.' },
    ),
    requestId: S,
  },
  { ...Closed, description: 'Where the signed checkpoints of the organization’s journal stand. Private, no-store.' },
);
export type JournalStatusResponse = Static<typeof JournalStatusResponseSchema>;
