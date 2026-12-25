import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import {
  createServerSchema,
  overCapacity,
  updateServerSchema,
  type ServerRow,
  type ServersService,
} from './service.ts';

const idParams = z.object({ id: z.uuid() });

/** Nunca devolve o token do Easypanel, nem cifrado. */
function serializeServer(server: ServerRow, siloCount?: number) {
  return {
    id: server.id,
    name: server.name,
    kind: server.kind,
    api_url: server.apiUrl,
    has_api_token: server.apiTokenEnc !== null,
    backup_storage_provider_id: server.backupStorageProviderId,
    public_ipv4: server.publicIpv4,
    status: server.status,
    max_memory_pct: server.maxMemoryPct,
    max_disk_pct: server.maxDiskPct,
    max_silos: server.maxSilos,
    last_capacity: server.lastCapacity,
    over_capacity: overCapacity(server),
    ...(siloCount !== undefined ? { silos: siloCount } : {}),
    created_at: server.createdAt.toISOString(),
  };
}

export function registerServerRoutes(app: FastifyInstance, service: ServersService): void {
  app.get('/api/servers', async (request) => {
    requireActor(request);
    return { data: (await service.list()).map((row) => serializeServer(row.server, row.silos)) };
  });

  app.post('/api/servers', async (request, reply) => {
    const { actor } = requireActor(request);
    return reply.status(201).send(serializeServer(await service.create(actor, createServerSchema.parse(request.body))));
  });

  app.patch('/api/servers/:id', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializeServer(await service.update(actor, id, updateServerSchema.parse(request.body)));
  });

  app.post('/api/servers/:id/measurements', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    await service.measure(id);
    return serializeServer(await service.get(id));
  });
}
