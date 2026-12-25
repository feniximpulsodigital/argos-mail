import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import type { Clock } from '@argos/shared/dates';
import type { NonceStore } from '@argos/shared/internal-api';
import { registerSecurityHeaders, registerSpaAndProblems, type SecretBox } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerPublicRoutes } from './billing/public-routes.ts';
import { registerAiRoutes } from './ai/routes.ts';
import { registerBillingRoutes } from './billing/routes.ts';
import type { Services } from './context.ts';
import type { Database } from './db/client.ts';
import { registerSessionHandling } from './http/session.ts';
import { registerInternalRoutes } from './monitoring/heartbeat-routes.ts';
import { registerMonitoringRoutes } from './monitoring/routes.ts';
import { registerPlanRoutes } from './plans/routes.ts';
import { registerProvisioningRoutes } from './provisioning/routes.ts';
import { registerServerRoutes } from './servers/routes.ts';
import { registerEngineVersionRoutes } from './engine-versions/routes.ts';
import { registerTenantRoutes } from './tenants/routes.ts';
import { registerUserRoutes } from './users/routes.ts';
import { registerAnnouncementRoutes } from './announcements/routes.ts';
import { registerSupportRoutes } from './support/routes.ts';
import { registerSendingRoutes } from './sending/routes.ts';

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
  /** Origens do site de vendas aceitas no CORS da API pública. */
  publicSiteOrigins?: readonly string[];
  /** Checkouts por minuto e por IP (padrão 5). */
  checkoutPerMinute?: number;
  /** `fetch` das consultas externas da API pública (CEP). */
  publicFetch?: typeof fetch;
}

/** Prefixos que nunca devolvem a SPA. */
export const API_PREFIXES = ['/api/', '/public/', '/webhooks/', '/internal/'] as const;

/** Servidor do Painel Master: API do painel, API pública do site, API interna dos silos, webhooks e a SPA. */
export async function buildMasterApp(options: MasterAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true, bodyLimit: 1024 * 1024 });
  registerSecurityHeaders(app, { hsts: options.cookieSecure });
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
  registerSupportRoutes(app, services.support);
  registerSendingRoutes(app, services.sending);
  registerAiRoutes(app, services.ai);
  registerAnnouncementRoutes(app, services.announcements);
  registerPlanRoutes(app, services.plans);
  registerTenantRoutes(app, services.tenants);
  registerServerRoutes(app, services.servers);
  registerEngineVersionRoutes(app, services.engineVersions, services.silos);
  registerProvisioningRoutes(app, services.provisioning);
  registerMonitoringRoutes(app, services.alerts, options.db);
  registerBillingRoutes(app, {
    settings: services.settings,
    billing: services.billing,
    planChange: services.planChange,
    finance: services.finance,
    dunning: services.dunning,
    priceMigrations: services.priceMigrations,
  });
  await registerPublicRoutes(app, {
    plans: services.plans,
    tenants: services.tenants,
    checkout: services.checkout,
    events: services.events,
    allowedOrigins: options.publicSiteOrigins ?? [],
    ...(options.checkoutPerMinute !== undefined ? { checkoutPerMinute: options.checkoutPerMinute } : {}),
    ...(options.publicFetch ? { fetch: options.publicFetch } : {}),
  });
  await registerInternalRoutes(app, {
    db: options.db,
    secretBox: options.secretBox,
    nonceStore: options.nonceStore,
    alerts: services.alerts,
    clock: options.clock,
    billing: services.billing,
    sending: services.sending,
    mailer: services.mailer,
    ai: services.ai,
    silos: services.silos,
  });

  return app;
}
