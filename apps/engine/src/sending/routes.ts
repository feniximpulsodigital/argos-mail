/**
 * Rotas públicas do envio: pixel de abertura (`/t/o/{token}`), clique (`/t/c/{token}`, redireciona
 * para o link original) e o endpoint dos eventos do SES pelo SNS (`POST /webhooks/ses-events`).
 * Funcionam com a conta suspensa (eventos e cliques de emails já enviados continuam chegando).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import { escapeHtml, page } from '../public-pages/html.ts';
import { TRANSPARENT_GIF } from './tracking.ts';

const tokenParams = z.object({ token: z.string().min(10).max(1000) });

export function registerSendingPublicRoutes(app: FastifyInstance, services: Services, perMinute = 600): void {
  const rateLimit = { config: { rateLimit: { max: perMinute, timeWindow: '1 minute' } } };

  app.get('/t/o/:token', rateLimit, async (request, reply) => {
    const parsed = tokenParams.safeParse(request.params);
    if (parsed.success) await services.tracking.recordOpen(parsed.data.token, request.headers['user-agent'] ?? null);
    return reply
      .header('content-type', 'image/gif')
      .header('cache-control', 'no-store, no-cache, must-revalidate, private')
      .send(TRANSPARENT_GIF);
  });

  app.get('/t/c/:token', rateLimit, async (request, reply) => {
    const parsed = tokenParams.safeParse(request.params);
    const target = parsed.success
      ? await services.tracking.recordClick(parsed.data.token, request.headers['user-agent'] ?? null)
      : null;
    if (!target) {
      return reply
        .status(404)
        .type('text/html; charset=utf-8')
        .send(
          page({
            title: 'Link inválido',
            content: `<p>${escapeHtml('Este link não é válido ou expirou.')}</p>`,
            account: await services.lists.accountName(),
            badge: false,
          }),
        );
    }
    return reply.header('cache-control', 'no-store').redirect(target, 302);
  });

  app.post('/webhooks/ses-events', { bodyLimit: 256 * 1024 }, async (request) => {
    const outcome = await services.sesEvents.receive(request.body);
    return { ok: true, outcome };
  });
}
