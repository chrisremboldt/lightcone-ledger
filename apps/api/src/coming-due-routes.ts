import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ComingDueQuerySchema, type ComingDueQuery } from '@ledger/contracts';
import { getComingDue } from '@ledger/domain';
import { withScope, type AuthContext, type Pool } from '@ledger/persistence';

export const COMING_DUE_PATH = '/v1/coming-due';

/**
 * What comes due (docs/design/coming-due.md): a read only, made from the latest results of the adopted rules under
 * the reader's own scope. The read names its list as not the reader's own instead of refusing the page.
 */
export function registerComingDueRoutes(
  app: FastifyInstance,
  options: { pool: Pool; principal: (request: FastifyRequest) => AuthContext },
): void {
  const { pool, principal } = options;
  app.get<{ Querystring: ComingDueQuery }>(
    COMING_DUE_PATH,
    { schema: { querystring: ComingDueQuerySchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withScope(
        pool,
        principal(request),
        (client, who) => getComingDue(client, who, request.query),
        undefined,
        true,
      );
    },
  );
}
