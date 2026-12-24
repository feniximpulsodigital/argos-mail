import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import { sendingPauseSchema, type SendingService } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerSendingRoutes(app: FastifyInstance, sending: SendingService): void {
  app.get('/api/tenants/:id/sending', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    return sending.overview(id);
  });

  /** Pausa o envio do cliente inteiro (motivo obrigatório, fica no histórico e no audit log). */
  app.post('/api/tenants/:id/sending-pause', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const { reason } = sendingPauseSchema.parse(request.body);
    return sending.setPaused(actor, id, true, reason);
  });

  app.post('/api/tenants/:id/sending-resume', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const { reason } = sendingPauseSchema.parse(request.body);
    return sending.setPaused(actor, id, false, reason);
  });
}
