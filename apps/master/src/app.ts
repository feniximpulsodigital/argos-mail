import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import type { Clock } from '@argos/shared/dates';
import type { NonceStore } from '@argos/shared/internal-api';
import { registerSpaAndProblems, type SecretBox } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerAuthRoutes } from './auth/routes.ts';
import type { Services } from './context.ts';
import type { Database } from './db/client.ts';
import { registerSessionHandling } from './http/session.ts';
import { registerInternalRoutes } from './monitoring/heartbeat-routes.ts';
import { registerMonitoringRoutes } from './monitoring/routes.ts';
import { registerPlanRoutes } from './plans/routes.ts';
import { registerProvisioningRoutes } from './provisioning/routes.ts';
import { registerServerRoutes } from './servers/routes.ts';
import { registerTenantRoutes } from './tenants/routes.ts';
import { registerUserRoutes } from './users/routes.ts';

export interface MasterAppOptions {
  version: string;
  services: Services;
  db: Database;
  secretBox: SecretBox;
  nonceStore: NonceStore;
  clock: Clock;
  /** `Secure` no cookie de sessão (desligue só em dev local sem HTTPS). */
  cookieSecure: boolean;
  /** Tentativas de login/2FA por minuto e por IP (padrão 10). */
  credentialAttemptsPerMinute?: number;
  logger?: FastifyServerOptions['logger'];
  /** Pasta com o build do painel (SPA). */
  webRoot?: string | undefined;
}

/** Prefixos que nunca devolvem a SPA. */
export const API_PREFIXES = ['/api/', '/public/', '/webhooks/', '/internal/'] as const;

/** Servidor do Painel Master: API do painel, API interna dos silos, webhooks e a SPA. */
export async function buildMasterApp(options: MasterAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true, bodyLimit: 1024 * 1024 });
  await registerSpaAndProblems(app, { webRoot: options.webRoot, apiPrefixes: API_PREFIXES });
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });

  const { services } = options;
  registerSessionHandling(app, { auth: services.auth, cookieSecure: options.cookieSecure });

  app.get('/health', () => ({ status: 'ok', version: options.version }));
  registerAuthRoutes(app, services.auth, {
    cookieSecure: options.cookieSecure,
    credentialAttemptsPerMinute: options.credentialAttemptsPerMinute ?? 10,
  });
  registerUserRoutes(app, services.users);
  registerPlanRoutes(app, services.plans);
  registerTenantRoutes(app, services.tenants);
  registerServerRoutes(app, services.servers);
  registerProvisioningRoutes(app, services.provisioning);
  registerMonitoringRoutes(app, services.alerts, options.db);
  await registerInternalRoutes(app, {
    db: options.db,
    secretBox: options.secretBox,
    nonceStore: options.nonceStore,
    alerts: services.alerts,
    clock: options.clock,
  });

  return app;
}
