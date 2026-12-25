/**
 * `/v1/files` (upload por URL pré-assinada) e o link público estável `/f/<id>/<nome>`.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import type { v1Actor } from '../http/actor.ts';
import { fileQuerySchema, uploadInputSchema } from './service.ts';

const idParams = z.object({ id: z.uuid() });

export function registerFilesV1(
  app: FastifyInstance,
  services: Services,
  actor: (request: Parameters<typeof v1Actor>[1]) => ReturnType<typeof v1Actor>,
): void {
  const { files } = services;
  const id = (params: unknown) => idParams.parse(params).id;

  app.get('/v1/files', async (request) => files.list(await actor(request), fileQuerySchema.parse(request.query)));
  /** Pede o upload: devolve o arquivo (pendente) e a URL pré-assinada para o navegador enviar. */
  app.post('/v1/files', async (request, reply) => {
    const created = await files.createUpload(await actor(request), uploadInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  /** O navegador terminou o envio: confere no bucket e libera. */
  app.post('/v1/files/:id/confirmation', async (request) => files.confirm(await actor(request), id(request.params)));
  app.delete('/v1/files/:id', async (request, reply) => {
    await files.remove(await actor(request), id(request.params));
    return reply.status(204).send();
  });
}

export function registerFilesPublic(app: FastifyInstance, services: Services, perMinute = 600): void {
  app.get(
    '/f/:id/:name',
    { config: { rateLimit: { max: perMinute, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = z.object({ id: z.uuid(), name: z.string().max(200) }).safeParse(request.params);
      const location = parsed.success ? await services.files.publicLocation(parsed.data.id) : null;
      if (!location) return reply.status(404).type('text/plain; charset=utf-8').send('Arquivo não encontrado.');
      // Cache curto: a URL de leitura assinada vence em minutos.
      return reply.header('cache-control', 'public, max-age=300').redirect(location, 302);
    },
  );
}
