import { registerSpaAndProblems } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export interface PublicAppOptions {
  version: string;
  logger?: FastifyServerOptions['logger'];
  /** Pasta com o build do console (SPA). */
  webRoot?: string | undefined;
}

/** Servidor público do engine: console, API /v1 e páginas públicas (atrás do Traefik). */
export async function buildPublicApp(options: PublicAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true });
  await registerSpaAndProblems(app, { webRoot: options.webRoot, apiPrefixes: ['/v1/', '/internal/', '/mcp'] });

  // Vivacidade do processo (o Traefik e o orquestrador usam). Não consulta o banco.
  app.get('/health', () => ({ status: 'ok', version: options.version }));

  return app;
}
