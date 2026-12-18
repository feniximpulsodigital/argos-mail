import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import type { ProvisioningService, RunRow, StepRow } from './service.ts';

const iso = (value: Date | null) => value?.toISOString() ?? null;

function serializeRun(run: RunRow) {
  return {
    id: run.id,
    tenant_id: run.tenantId,
    kind: run.kind,
    status: run.status,
    error: run.error,
    created_at: run.createdAt.toISOString(),
    started_at: iso(run.startedAt),
    finished_at: iso(run.finishedAt),
  };
}

/** O output do bootstrap tem o link de ativação cifrado: não sai do servidor. */
function publicOutput(output: Record<string, unknown> | null) {
  if (!output) return null;
  return Object.fromEntries(Object.entries(output).filter(([key]) => !key.endsWith('_enc')));
}

function serializeStep(step: StepRow) {
  return {
    step: step.step,
    position: step.position,
    status: step.status,
    attempts: step.attempts,
    error: step.error,
    output: publicOutput(step.output),
    started_at: iso(step.startedAt),
    finished_at: iso(step.finishedAt),
  };
}

export function registerProvisioningRoutes(app: FastifyInstance, service: ProvisioningService): void {
  app.get('/api/tenants/:id/provisioning-runs', async (request) => {
    requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return { data: (await service.listRuns(id)).map(serializeRun) };
  });

  app.post('/api/tenants/:id/provisioning-runs', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return reply.status(202).send(serializeRun(await service.start(actor, id)));
  });

  app.get('/api/provisioning-runs/:id', async (request) => {
    requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { run, steps } = await service.getRun(id);
    return { ...serializeRun(run), steps: steps.map(serializeStep) };
  });

  app.post('/api/provisioning-runs/:id/retries', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return reply.status(202).send(serializeRun(await service.retry(actor, id)));
  });
}
