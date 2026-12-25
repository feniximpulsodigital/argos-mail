/**
 * `/v1/segments`, `/v1/segment-previews`, `/v1/events`, `/v1/event-names`, `/v1/automations` e as
 * jornadas. Rotas finas: validam e chamam o service (permissão e audit log ficam lá).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import { eventBatchSchema } from '../events/service.ts';
import type { v1Actor } from '../http/actor.ts';
import {
  segmentInputSchema,
  segmentMembersQuerySchema,
  segmentPreviewSchema,
  segmentUpdateSchema,
} from '../segments/service.ts';
import { automationInputSchema, automationStateSchema, automationUpdateSchema, journeyQuerySchema } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerIntelligenceV1(
  app: FastifyInstance,
  services: Services,
  actor: (request: Parameters<typeof v1Actor>[1]) => ReturnType<typeof v1Actor>,
): void {
  const { segments, events, automations } = services;
  const id = (params: unknown) => idParams.parse(params).id;

  // --- Segmentos ---------------------------------------------------------------------------
  app.get('/v1/segments', async (request) => segments.list(await actor(request)));
  app.post('/v1/segments', async (request, reply) => {
    const created = await segments.create(await actor(request), segmentInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/segments/:id', async (request) => segments.get(await actor(request), id(request.params)));
  app.patch('/v1/segments/:id', async (request) =>
    segments.update(await actor(request), id(request.params), segmentUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/segments/:id', async (request, reply) => {
    await segments.remove(await actor(request), id(request.params));
    return reply.status(204).send();
  });
  app.get('/v1/segments/:id/members', async (request) =>
    segments.members(await actor(request), id(request.params), segmentMembersQuerySchema.parse(request.query)),
  );
  /** Contagem ao vivo enquanto o cliente monta as condições (não grava nada). */
  app.post('/v1/segment-previews', async (request) =>
    segments.preview(await actor(request), segmentPreviewSchema.parse(request.body).definition),
  );

  // --- Eventos personalizados ----------------------------------------------------------------
  app.post('/v1/events', async (request, reply) => {
    const result = await events.ingest(await actor(request), eventBatchSchema.parse(request.body));
    return reply.status(202).send(result);
  });
  app.get('/v1/event-names', async (request) => events.names(await actor(request)));

  // --- Automações ----------------------------------------------------------------------------
  app.get('/v1/automations', async (request) => automations.list(await actor(request)));
  app.post('/v1/automations', async (request, reply) => {
    const created = await automations.create(await actor(request), automationInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/automations/:id', async (request) => automations.get(await actor(request), id(request.params)));
  app.patch('/v1/automations/:id', async (request) =>
    automations.update(await actor(request), id(request.params), automationUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/automations/:id', async (request, reply) => {
    await automations.remove(await actor(request), id(request.params));
    return reply.status(204).send();
  });
  /** `active` (ativar) ou `paused` (pausar; as jornadas ficam onde estão). */
  app.put('/v1/automations/:id/state', async (request) =>
    automations.changeState(await actor(request), id(request.params), automationStateSchema.parse(request.body)),
  );
  app.get('/v1/automations/:id/stats', async (request) => automations.stats(await actor(request), id(request.params)));
  app.get('/v1/automations/:id/journeys', async (request) =>
    automations.journeys(await actor(request), id(request.params), journeyQuerySchema.parse(request.query)),
  );
  app.get('/v1/journeys/:id', async (request) => automations.journey(await actor(request), id(request.params)));
}
