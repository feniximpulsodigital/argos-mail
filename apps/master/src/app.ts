import { registerSpaAndProblems } from '@argos/server-kit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export interface MasterAppOptions {
  version: string;
  logger?: FastifyServerOptions['logger'];
  /** Pasta com o build do painel (SPA). */
  webRoot?: string | undefined;
}

/** Servidor do Painel Master: API do painel, API pública do site, webhooks e a SPA. */
export async function buildMasterApp(options: MasterAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true });
  await registerSpaAndProblems(app, { webRoot: options.webRoot, apiPrefixes: ['/api/', '/public/', '/webhooks/'] });

  app.get('/health', () => ({ status: 'ok', version: options.version }));

  return app;
}
