import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import type { SiloControl } from '../silos/control.ts';
import {
  engineVersionInputSchema,
  rolloutInputSchema,
  type EngineVersionRow,
  type EngineVersionsService,
  type RolloutItemRow,
  type RolloutRow,
} from './service.ts';

const idParams = z.object({ id: z.uuid() });

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function serializeVersion(row: EngineVersionRow & { silos?: number }) {
  return {
    id: row.id,
    version: row.version,
    image: row.image,
    notes: row.notes,
    is_default: row.isDefault,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    ...(row.silos !== undefined ? { silos: row.silos } : {}),
  };
}

function serializeRollout(row: RolloutRow & { version: string | null }) {
  return {
    id: row.id,
    kind: row.kind,
    version: row.version,
    status: row.status,
    halt_reason: row.haltReason,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    finished_at: iso(row.finishedAt),
  };
}

function serializeItem(row: RolloutItemRow & { slug: string }) {
  return {
    tenant_id: row.tenantId,
    slug: row.slug,
    previous_image: row.previousImage,
    target_image: row.targetImage,
    target_version: row.targetVersion,
    status: row.status,
    error: row.error,
    started_at: iso(row.startedAt),
    finished_at: iso(row.finishedAt),
  };
}

export function registerEngineVersionRoutes(
  app: FastifyInstance,
  service: EngineVersionsService,
  silos: SiloControl,
): void {
  app.get('/api/engine-versions', async (request) => {
    requireActor(request);
    return { data: (await service.list()).map(serializeVersion) };
  });

  app.post('/api/engine-versions', async (request, reply) => {
    const { actor } = requireActor(request);
    const row = await service.create(actor, engineVersionInputSchema.parse(request.body));
    return reply.status(201).send(serializeVersion(row));
  });

  app.put('/api/engine-versions/:id/default', async (request) => {
    const { actor } = requireActor(request);
    return serializeVersion(await service.setDefault(actor, idParams.parse(request.params).id));
  });

  app.post('/api/engine-versions/:id/rollouts', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const rollout = await service.startRollout(actor, id, rolloutInputSchema.parse(request.body));
    const full = await service.getRollout(rollout.id);
    return reply.status(201).send({ ...serializeRollout(full), items: full.items.map(serializeItem) });
  });

  app.post('/api/tenants/:id/engine-rollbacks', async (request, reply) => {
    const { actor } = requireActor(request);
    const rollout = await service.rollbackTenant(actor, idParams.parse(request.params).id);
    const full = await service.getRollout(rollout.id);
    return reply.status(201).send({ ...serializeRollout(full), items: full.items.map(serializeItem) });
  });

  app.post('/api/tenants/:id/backups', async (request, reply) => {
    const { actor } = requireActor(request);
    await silos.forceBackup(actor, idParams.parse(request.params).id);
    return reply.status(202).send({ requested: true });
  });

  app.get('/api/engine-rollouts', async (request) => {
    requireActor(request);
    return { data: (await service.listRollouts()).map(serializeRollout) };
  });

  app.get('/api/engine-rollouts/:id', async (request) => {
    requireActor(request);
    const full = await service.getRollout(idParams.parse(request.params).id);
    return { ...serializeRollout(full), items: full.items.map(serializeItem) };
  });
}
