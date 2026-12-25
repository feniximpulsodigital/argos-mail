/** `/v1/broadcasts`: campanhas, estado (enviar, agendar, pausar, retomar, cancelar), relatório. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import type { v1Actor } from '../http/actor.ts';
import {
  audienceEstimateSchema,
  broadcastInputSchema,
  broadcastQuerySchema,
  broadcastStateSchema,
  broadcastUpdateSchema,
  recipientQuerySchema,
  winnerSchema,
} from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerBroadcastsV1(
  app: FastifyInstance,
  services: Services,
  actor: (request: Parameters<typeof v1Actor>[1]) => ReturnType<typeof v1Actor>,
): void {
  const { broadcasts } = services;
  const id = (params: unknown) => idParams.parse(params).id;

  app.get('/v1/broadcasts', async (request) =>
    broadcasts.list(await actor(request), broadcastQuerySchema.parse(request.query)),
  );
  app.post('/v1/broadcasts', async (request, reply) => {
    const created = await broadcasts.create(await actor(request), broadcastInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/broadcasts/:id', async (request) => broadcasts.get(await actor(request), id(request.params)));
  app.patch('/v1/broadcasts/:id', async (request) =>
    broadcasts.update(await actor(request), id(request.params), broadcastUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/broadcasts/:id', async (request, reply) => {
    await broadcasts.remove(await actor(request), id(request.params));
    return reply.status(204).send();
  });
  /** Estado da campanha: `sending` (enviar agora / retomar), `scheduled`, `paused`, `canceled`, `draft`. */
  app.put('/v1/broadcasts/:id/state', async (request) =>
    broadcasts.changeState(await actor(request), id(request.params), broadcastStateSchema.parse(request.body)),
  );
  /** Vencedora do teste A/B escolhida à mão (ou antes do fim da espera). */
  app.put('/v1/broadcasts/:id/winner', async (request) =>
    broadcasts.chooseWinner(await actor(request), id(request.params), winnerSchema.parse(request.body).variant_id),
  );
  /** Reenvio para quem falhou nos últimos 7 dias. */
  app.post('/v1/broadcasts/:id/retries', async (request, reply) => {
    const result = await broadcasts.retryFailed(await actor(request), id(request.params));
    return reply.status(202).send(result);
  });
  app.get('/v1/broadcasts/:id/report', async (request) => broadcasts.report(await actor(request), id(request.params)));
  app.get('/v1/broadcasts/:id/recipients', async (request) =>
    broadcasts.recipients(await actor(request), id(request.params), recipientQuerySchema.parse(request.query)),
  );
  /** Tamanho da audiência enquanto o cliente escolhe as listas. */
  app.post('/v1/audience-estimates', async (request) =>
    broadcasts.estimate(await actor(request), audienceEstimateSchema.parse(request.body)),
  );
}
