import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import { registerSpaAndProblems } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { ConsoleAuthService } from './console/auth-service.ts';
import { registerConsoleRoutes } from './console/routes.ts';
import { registerAccountGate, type AccountGate } from './silo/account-gate.ts';

export interface PublicAppOptions {
  version: string;
  logger?: FastifyServerOptions['logger'];
  /** Pasta com o build do console (SPA). */
  webRoot?: string | undefined;
  /** Acesso ao console; ausente nos testes que não usam banco. */
  console?: { auth: ConsoleAuthService; cookieSecure: boolean };
  /** Suspensão por falta de pagamento (402) e exportação de dados; ausente nos testes sem banco. */
  account?: AccountGate;
}

/** Servidor público do engine: console, API /v1 e páginas públicas (atrás do Traefik). */
export async function buildPublicApp(options: PublicAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true });
  await registerSpaAndProblems(app, {
    webRoot: options.webRoot,
    apiPrefixes: ['/v1/', '/internal/', '/mcp', '/console-api/'],
  });
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });

  // Vivacidade do processo (o Traefik e o orquestrador usam). Não consulta o banco.
  app.get('/health', () => ({ status: 'ok', version: options.version }));

  if (options.account) registerAccountGate(app, options.account);
  if (options.console) {
    registerConsoleRoutes(app, options.console.auth, options.console.cookieSecure, options.account);
  }
  return app;
}
