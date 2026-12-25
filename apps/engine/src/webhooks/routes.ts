/**
 * `/v1/webhook-endpoints` e o histórico de entregas. Rotas finas: validam e chamam o service.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import type { v1Actor } from '../http/actor.ts';
import { deliveryQuerySchema, webhookEndpointInputSchema, webhookEndpointUpdateSchema } from './service.ts';

const idParams = z.object({ id: z.uuid() });
const deliveryParams = z.object({ id: z.uuid(), deliveryId: z.uuid() });

export function registerWebhooksV1(
  app: FastifyInstance,
  services: Services,
  actor: (request: Parameters<typeof v1Actor>[1]) => ReturnType<typeof v1Actor>,
): void {
  const { webhooks } = services;
  const id = (params: unknown) => idParams.parse(params).id;

  app.get('/v1/webhook-endpoints', async (request) => webhooks.list(await actor(request)));
  app.post('/v1/webhook-endpoints', async (request, reply) => {
    const created = await webhooks.create(await actor(request), webhookEndpointInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/webhook-endpoints/:id', async (request) => webhooks.get(await actor(request), id(request.params)));
  app.patch('/v1/webhook-endpoints/:id', async (request) =>
    webhooks.update(await actor(request), id(request.params), webhookEndpointUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/webhook-endpoints/:id', async (request, reply) => {
    await webhooks.remove(await actor(request), id(request.params));
    return reply.status(204).send();
  });
  /** Novo segredo (mostrado só nesta resposta). */
  app.post('/v1/webhook-endpoints/:id/secret', async (request) =>
    webhooks.rotateSecret(await actor(request), id(request.params)),
  );
  /** Entrega de teste agora (`webhook.test`), com o resultado. */
  app.post('/v1/webhook-endpoints/:id/test-deliveries', async (request, reply) => {
    const delivery = await webhooks.test(await actor(request), id(request.params));
    return reply.status(201).send(delivery);
  });
  app.get('/v1/webhook-endpoints/:id/deliveries', async (request) =>
    webhooks.deliveries(await actor(request), id(request.params), deliveryQuerySchema.parse(request.query)),
  );
  /** Reenvio: a entrega volta para a fila. */
  app.post('/v1/webhook-endpoints/:id/deliveries/:deliveryId/attempts', async (request, reply) => {
    const params = deliveryParams.parse(request.params);
    const delivery = await webhooks.redeliver(await actor(request), params.id, params.deliveryId);
    return reply.status(202).send(delivery);
  });
}
