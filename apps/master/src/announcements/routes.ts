import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import { announcementInputSchema, type AnnouncementsService } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerAnnouncementRoutes(app: FastifyInstance, service: AnnouncementsService): void {
  app.get('/api/announcements', async (request) => {
    requireActor(request);
    return { data: await service.list() };
  });

  app.post('/api/announcements', async (request, reply) => {
    const { actor } = requireActor(request);
    const created = await service.create(actor, announcementInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.put('/api/announcements/:id', async (request) => {
    const { actor } = requireActor(request);
    return service.update(actor, idParams.parse(request.params).id, announcementInputSchema.parse(request.body));
  });

  app.delete('/api/announcements/:id', async (request, reply) => {
    const { actor } = requireActor(request);
    await service.remove(actor, idParams.parse(request.params).id);
    return reply.status(204).send();
  });
}
