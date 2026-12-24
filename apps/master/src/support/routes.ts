import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import { supportSessionSchema, type SupportService } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerSupportRoutes(app: FastifyInstance, support: SupportService): void {
  /** Gera o link de entrada no console do cliente (abrir em nova aba; vale uma vez, por 15 minutos). */
  app.post('/api/tenants/:id/support-sessions', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const { reason } = supportSessionSchema.parse(request.body);
    return reply.status(201).send(await support.openSession(actor, id, reason));
  });
}
