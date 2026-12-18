import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { registerProblemHandlers, sendNotFound } from './problem.ts';

export interface SpaOptions {
  /** Pasta com o build da SPA; se não existir, nada é servido. */
  webRoot?: string | undefined;
  /** Prefixos que nunca devolvem o index.html (APIs). */
  apiPrefixes: readonly string[];
}

/**
 * Registra os handlers de erro (problem+json) e, se houver build, serve a SPA: rotas do navegador
 * (GET fora dos prefixos de API) devolvem o index.html; o resto vira 404 em problem+json.
 */
export async function registerSpaAndProblems(app: FastifyInstance, options: SpaOptions): Promise<void> {
  const webRoot = options.webRoot !== undefined && existsSync(options.webRoot) ? options.webRoot : undefined;

  registerProblemHandlers(app, (request, reply) => {
    const browserRoute =
      request.method === 'GET' && !options.apiPrefixes.some((prefix) => request.url.startsWith(prefix));
    return webRoot !== undefined && browserRoute ? reply.sendFile('index.html') : sendNotFound(request, reply);
  });

  if (webRoot !== undefined) {
    await app.register(fastifyStatic, { root: webRoot, wildcard: false });
  }
}
