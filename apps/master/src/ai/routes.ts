import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import { aiSettingsSchema, tenantAiSchema, type AiControlService } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerAiRoutes(app: FastifyInstance, ai: AiControlService): void {
  app.get('/api/settings/ai', async (request) => {
    requireActor(request);
    return ai.settings();
  });

  /** Chave geral e catálogo: reaplicados em todos os silos ativos na hora. */
  app.put('/api/settings/ai', async (request) => {
    const { actor } = requireActor(request);
    return ai.updateSettings(actor, aiSettingsSchema.parse(request.body));
  });

  app.get('/api/tenants/:id/ai', async (request) => {
    requireActor(request);
    return ai.overview(idParams.parse(request.params).id);
  });

  /** Bloqueia ou libera a IA de um cliente (motivo obrigatório, vai para o histórico). */
  app.put('/api/tenants/:id/ai', async (request) => {
    const { actor } = requireActor(request);
    return ai.setBlocked(actor, idParams.parse(request.params).id, tenantAiSchema.parse(request.body));
  });
}
