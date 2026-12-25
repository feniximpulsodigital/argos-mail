import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import { registerSecurityHeaders, registerSpaAndProblems } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerAiRoutes } from './ai/routes.ts';
import { registerConsoleRoutes } from './console/routes.ts';
import type { Services } from './context.ts';
import { registerSessionHook } from './http/actor.ts';
import { registerPublicPages } from './public-pages/routes.ts';
import { registerSendingPublicRoutes } from './sending/routes.ts';
import { registerFilesPublic } from './files/routes.ts';
import { registerAccountGate } from './silo/account-gate.ts';
import { registerV1Routes } from './v1/routes.ts';

export interface PublicAppOptions {
  version: string;
  logger?: FastifyServerOptions['logger'];
  /** Pasta com o build do console (SPA). */
  webRoot?: string | undefined;
  /** Services do silo; ausente nos testes que não usam banco. */
  services?: Services;
  cookieSecure?: boolean;
  /** Limites por minuto (padrão de produção em `DEFAULT_RATE_LIMITS`; os testes aumentam). */
  rateLimits?: Partial<RateLimits>;
}

export interface RateLimits {
  /** Login, ativação, código por email, 2FA (por IP). */
  credentials: number;
  /** Formulário público e ações das páginas públicas (por IP). */
  publicActions: number;
  /** Páginas públicas abertas (por IP). */
  publicPages: number;
  /** API `/v1` (por chave de API ou sessão). */
  v1: number;
  /** Servidor MCP (por token). */
  mcp: number;
  /** Endpoints OAuth: autorização, token, registro e revogação (por IP). */
  oauth: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  credentials: 10,
  publicActions: 10,
  publicPages: 60,
  v1: 600,
  mcp: 300,
  oauth: 30,
};

/** Servidor público do engine: console, API /v1 e páginas públicas (atrás do Traefik). */
export async function buildPublicApp(options: PublicAppOptions): Promise<FastifyInstance> {
  // Links assinados das páginas públicas passam dos 100 caracteres padrão de um parâmetro de rota.
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true, routerOptions: { maxParamLength: 1000 } });
  registerSecurityHeaders(app, { hsts: options.cookieSecure === true });
  await registerSpaAndProblems(app, {
    webRoot: options.webRoot,
    // `/oauth/consent` fica com o console (SPA); os endpoints do servidor de autorização, não.
    apiPrefixes: [
      '/v1/',
      '/internal/',
      '/mcp',
      '/console-api/',
      '/public/',
      '/p/',
      '/t/',
      '/f/',
      '/webhooks/',
      '/.well-known/',
      '/oauth/authorize',
      '/oauth/token',
      '/oauth/register',
      '/oauth/revoke',
    ],
  });
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });

  // Vivacidade do processo (o Traefik e o orquestrador usam). Não consulta o banco.
  app.get('/health', () => ({ status: 'ok', version: options.version }));

  const services = options.services;
  if (services) {
    const limits = { ...DEFAULT_RATE_LIMITS, ...options.rateLimits };
    registerAccountGate(app, services.silo);
    registerSessionHook(app, services);
    registerConsoleRoutes(app, services, options.cookieSecure ?? true, limits.credentials);
    registerV1Routes(app, services, limits.v1);
    registerPublicPages(app, services, { actions: limits.publicActions, pages: limits.publicPages });
    registerSendingPublicRoutes(app, services);
    registerFilesPublic(app, services);
    registerAiRoutes(app, services, {
      version: options.version,
      mcpPerMinute: limits.mcp,
      oauthPerMinute: limits.oauth,
    });
  }
  return app;
}
