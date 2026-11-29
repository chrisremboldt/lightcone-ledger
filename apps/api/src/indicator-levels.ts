import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  IndicatorLevelsParamsSchema,
  IndicatorLevelsSetSchema,
  type IndicatorLevelsParams,
  type IndicatorLevelsSet,
} from '@ledger/contracts';
import { listIndicatorLevels, setIndicatorLevels } from '@ledger/domain';
import { withScope, type AuthContext, type Pool } from '@ledger/persistence';

const PATH = '/v1/indicators/:indicatorId/versions/:version/levels';

/** The target and alert level an organization sets for an indicator (docs/design/indicator-levels.md). */
export function registerIndicatorLevelRoutes(
  app: FastifyInstance,
  options: {
    pool: Pool;
    principal: (request: FastifyRequest) => AuthContext;
    key: (request: FastifyRequest) => string;
  },
): void {
  const { pool, principal, key } = options;
  app.get<{ Params: IndicatorLevelsParams }>(
    PATH,
    { schema: { params: IndicatorLevelsParamsSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withScope(
        pool,
        principal(request),
        (client, who) => listIndicatorLevels(client, who, request.params.indicatorId, Number(request.params.version)),
        undefined,
        true,
      );
    },
  );
  app.post<{ Params: IndicatorLevelsParams; Body: IndicatorLevelsSet }>(
    PATH,
    { schema: { params: IndicatorLevelsParamsSchema, body: IndicatorLevelsSetSchema } },
    async (request, reply) => {
      const set = await withScope(pool, principal(request), (client, who) =>
        setIndicatorLevels(
          client,
          who,
          request.params.indicatorId,
          Number(request.params.version),
          request.body,
          key(request),
        ),
      );
      return reply.code(set.replayed ? 200 : 201).send(set.response);
    },
  );
}
