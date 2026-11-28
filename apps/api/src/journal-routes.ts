import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  JOURNAL_KEYS_PATH,
  JournalCheckpointParamsSchema,
  JournalCheckpointQuerySchema,
  JournalConsistencyQuerySchema,
  type JournalCheckpointParams,
  type JournalCheckpointQuery,
  type JournalConsistencyQuery,
  type JournalKeysResponse,
} from '@ledger/contracts';
import {
  getJournalCheckpoint,
  journalCheckpointKeys,
  journalConsistency,
  journalKeysDocument,
  journalStatus,
  listJournalCheckpoints,
} from '@ledger/domain';
import { withScope, type AuthContext, type Pool } from '@ledger/persistence';

/** The route that needs no sign-in: the deployment's public keys, which name no organization. */
export const JOURNAL_PUBLIC_PATHS: readonly string[] = [JOURNAL_KEYS_PATH];

/** The keys as a page a person prints and keeps with the backups. */
function printable(document: JournalKeysResponse): string {
  const lines = ['Ledger: the public keys this deployment signs journal checkpoints with', '', document.statement, ''];
  if (document.origin)
    lines.push(
      `Name in every checkpoint: ${document.origin}/journal/<the journal's id>`,
      `Name its statements of time are signed under: ${document.origin}/clock`,
      'The time in a checkpoint is this deployment’s own statement. It is not a witness and adds no independence.',
      '',
    );
  for (const key of document.keys)
    lines.push(
      `${key.state === 'current' ? 'Current key' : 'Retired key'}`,
      `  Public key (base64): ${key.publicKey}`,
      `  SHA-256 of the key:  ${key.sha256}`,
      ...key.pem
        .trim()
        .split('\n')
        .map((line) => `  ${line}`),
      '',
    );
  return `${lines.join('\n')}\n`;
}

/**
 * Signed checkpoints of the journal (docs/design/journal-checkpoints.md): the deployment's public keys, without
 * sign-in, and the proof that the organization's journal only grew between two sizes.
 */
export function registerJournalRoutes(
  app: FastifyInstance,
  options: { pool: Pool; principal: (request: FastifyRequest) => AuthContext },
): void {
  const { pool, principal } = options;
  app.get(JOURNAL_KEYS_PATH, async (request, reply) => {
    const document = journalKeysDocument(journalCheckpointKeys());
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    if ((request.headers.accept ?? '').includes('text/plain'))
      return reply.type('text/plain; charset=utf-8').send(printable(document));
    return document;
  });
  app.get('/v1/journal', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return withScope(
      pool,
      principal(request),
      async (client, who) => ({ ...(await journalStatus(client, who.tenantId)), requestId: request.id }),
      'evidence:read',
      true,
    );
  });
  app.get<{ Querystring: JournalCheckpointQuery }>(
    '/v1/journal/checkpoints',
    { schema: { querystring: JournalCheckpointQuerySchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withScope(
        pool,
        principal(request),
        async (client, who) => ({
          ...(await listJournalCheckpoints(client, who.tenantId, request.query)),
          requestId: request.id,
        }),
        'evidence:read',
        true,
      );
    },
  );
  app.get<{ Params: JournalCheckpointParams }>(
    '/v1/journal/checkpoints/:id',
    { schema: { params: JournalCheckpointParamsSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withScope(
        pool,
        principal(request),
        async (client, who) => ({
          checkpoint: await getJournalCheckpoint(client, who.tenantId, request.params.id),
          requestId: request.id,
        }),
        'evidence:read',
        true,
      );
    },
  );
  app.get<{ Querystring: JournalConsistencyQuery }>(
    '/v1/journal/consistency',
    { schema: { querystring: JournalConsistencyQuerySchema } },
    async (request) =>
      withScope(
        pool,
        principal(request),
        async (client, who) => ({
          ...(await journalConsistency(client, who.tenantId, request.query.first, request.query.second)),
          requestId: request.id,
        }),
        'evidence:read',
        true,
      ),
  );
}
