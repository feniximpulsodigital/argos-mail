import {
  announcementsBodySchema,
  type AnnouncementsBody,
  type DailyUsage,
  supportSessionBodySchema,
  usageQuerySchema,
  bootstrapBodySchema,
  type BootstrapBody,
  type BootstrapResponse,
  engineInternalRoutes,
  limitsBodySchema,
  resumeBodySchema,
  suspendBodySchema,
  type LimitsBody,
  type ResumeBody,
  type SuspendBody,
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
  /** Estado da conta comandado pelo master; ausente nos testes sem banco. */
  silo?: {
    suspend(body: SuspendBody): Promise<void>;
    resume(body: ResumeBody): Promise<void>;
    updateLimits(body: LimitsBody): Promise<void>;
    suspension(): Promise<unknown>;
  };
  /** Uso diário, sessão de suporte e comunicados (Fase 4); ausentes nos testes sem banco. */
  account?: {
    usage(from: string, to: string): Promise<DailyUsage[]>;
    supportSession(input: {
      operator: { id: string; name: string; email: string };
      reason: string;
      ttlSeconds: number;
    }): Promise<{ loginUrl: string; expiresAt: Date }>;
    replaceAnnouncements(body: AnnouncementsBody): Promise<void>;
  };
  /** Filas do silo, para a saúde (pg-boss). */
  queues?: () => Promise<{ name: string; pending: number; active: number; failed: number }[]>;
  clock?: Clock;
  logger?: FastifyServerOptions['logger'];
}

/**
 * API interna do engine (ADR-0005): só escuta na rede interna do silo e toda requisição precisa
 * de assinatura HMAC válida: health, bootstrap, limites, suspensão/reativação, uso diário, sessão de
 * suporte (impersonação) e comunicados.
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
    const queues = deps.queues && database.ok ? await deps.queues().catch(() => []) : [];
    return healthResponseSchema.parse({
      status: database.ok ? 'ok' : 'down',
      version: deps.version,
      internal_api_version: INTERNAL_API_VERSION,
      uptime_seconds: Math.max(0, Math.floor((clock.now().getTime() - startedAt) / 1000)),
      checked_at: clock.now().toISOString(),
      database: { ok: database.ok, latency_ms: database.latencyMs, size_bytes: database.sizeBytes },
      queues,
      failed_jobs_24h: queues.reduce((sum, q) => sum + q.failed, 0),
      suspended: deps.silo ? (await deps.silo.suspension()) !== null : false,
    });
  });

  const bootstrap = deps.bootstrap;
  if (bootstrap) {
    app.post(engineInternalRoutes.bootstrap.path, async (request) =>
      bootstrap(bootstrapBodySchema.parse(request.body)),
    );
  }

  const silo = deps.silo;
  if (silo) {
    app.put(engineInternalRoutes.limits.path, async (request) => {
      await silo.updateLimits(limitsBodySchema.parse(request.body));
      return { ok: true as const };
    });
    app.post(engineInternalRoutes.suspend.path, async (request) => {
      await silo.suspend(suspendBodySchema.parse(request.body));
      return { ok: true as const };
    });
    app.post(engineInternalRoutes.resume.path, async (request) => {
      await silo.resume(resumeBodySchema.parse(request.body));
      return { ok: true as const };
    });
  }

  const account = deps.account;
  if (account) {
    app.get(engineInternalRoutes.usage.path, async (request) => {
      const query = usageQuerySchema.parse(request.query);
      return { days: await account.usage(query.from, query.to) };
    });
    app.post(engineInternalRoutes.supportSession.path, async (request) => {
      const body = supportSessionBodySchema.parse(request.body);
      const session = await account.supportSession({
        operator: body.operator,
        reason: body.reason,
        ttlSeconds: body.ttl_seconds,
      });
      return { login_url: session.loginUrl, expires_at: session.expiresAt.toISOString() };
    });
    app.post(engineInternalRoutes.announcements.path, async (request) => {
      await account.replaceAnnouncements(announcementsBodySchema.parse(request.body));
      return { ok: true as const };
    });
  }

  return app;
}
