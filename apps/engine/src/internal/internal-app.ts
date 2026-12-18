import {
  bootstrapBodySchema,
  type BootstrapBody,
  type BootstrapResponse,
  engineInternalRoutes,
  healthResponseSchema,
  INTERNAL_API_VERSION,
  verifyRequest,
  type NonceStore,
} from '@argos/shared/internal-api';
import { systemClock, type Clock } from '@argos/shared/dates';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerProblemHandlers, sendProblem, type DatabaseHealth } from '@argos/server-kit';

declare module 'fastify' {
  interface FastifyRequest {
    /** Corpo bruto, necessário para conferir a assinatura HMAC. */
    rawBody?: Buffer;
  }
}

export interface InternalAppDeps {
  version: string;
  secrets: readonly string[];
  nonceStore: NonceStore;
  checkDatabase: () => Promise<DatabaseHealth>;
  /** `POST /internal/bootstrap`; ausente nos testes sem banco. */
  bootstrap?: (body: BootstrapBody) => Promise<BootstrapResponse>;
  clock?: Clock;
  logger?: FastifyServerOptions['logger'];
}

/**
 * API interna do engine (ADR-0005): só escuta na rede interna do silo e toda requisição precisa
 * de assinatura HMAC válida. Nesta fase existem `/internal/health` e `/internal/bootstrap`; os demais
 * endpoints do contrato entram na Fase 4.
 */
export function buildInternalApp(deps: InternalAppDeps): FastifyInstance {
  const clock = deps.clock ?? systemClock;
  const startedAt = clock.now().getTime();
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 1024 * 1024 });
  registerProblemHandlers(app);

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body: Buffer, done) => {
    request.rawBody = body;
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(Object.assign(new Error('JSON inválido'), { statusCode: 400 }), undefined);
    }
  });

  app.addHook('preHandler', async (request, reply) => {
    const result = await verifyRequest(
      {
        method: request.method,
        pathWithQuery: request.url,
        body: request.rawBody,
        headers: request.headers,
      },
      { secrets: deps.secrets, nonceStore: deps.nonceStore, now: clock.now() },
    );
    if (!result.ok) {
      request.log.warn({ reason: result.reason }, 'requisição interna recusada');
      return sendProblem(reply, { status: 401, title: 'Assinatura inválida' });
    }
    return undefined;
  });

  app.get(engineInternalRoutes.health.path, async () => {
    const database = await deps.checkDatabase();
    return healthResponseSchema.parse({
      status: database.ok ? 'ok' : 'down',
      version: deps.version,
      internal_api_version: INTERNAL_API_VERSION,
      uptime_seconds: Math.max(0, Math.floor((clock.now().getTime() - startedAt) / 1000)),
      checked_at: clock.now().toISOString(),
      database: { ok: database.ok, latency_ms: database.latencyMs, size_bytes: database.sizeBytes },
      queues: [], // filas (pg-boss) entram na Fase 4
      failed_jobs_24h: 0,
      suspended: false, // estado de suspensão entra na Fase 4
    });
  });

  const bootstrap = deps.bootstrap;
  if (bootstrap) {
    app.post(engineInternalRoutes.bootstrap.path, async (request) =>
      bootstrap(bootstrapBodySchema.parse(request.body)),
    );
  }

  return app;
}
