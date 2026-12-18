import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import { createPlanSchema, priceInputSchema, reorderSchema, updatePlanSchema } from './schemas.ts';
import type { PlanView, PlansService, PriceVersionRow } from './service.ts';

const idParams = z.object({ id: z.uuid() });

function serializePrice(price: PriceVersionRow) {
  return {
    id: price.id,
    version: price.version,
    monthly_cents: price.monthlyCents,
    yearly_cents: price.yearlyCents,
    created_at: price.createdAt.toISOString(),
  };
}

export function serializePlan(plan: PlanView) {
  return {
    id: plan.id,
    slug: plan.slug,
    name: plan.name,
    description: plan.description,
    benefits: plan.benefits,
    visibility: plan.visibility,
    highlighted: plan.highlighted,
    trial_days: plan.trialDays,
    sort_order: plan.sortOrder,
    status: plan.status,
    limits: plan.limits,
    features: plan.features,
    overage: plan.overage,
    resources: plan.resources,
    sending_rate_per_second: plan.sendingRatePerSecond,
    price: serializePrice(plan.price),
    active_tenants: plan.activeTenants,
    created_at: plan.createdAt.toISOString(),
    updated_at: plan.updatedAt.toISOString(),
  };
}

export function registerPlanRoutes(app: FastifyInstance, service: PlansService): void {
  app.get('/api/plans', async (request) => {
    requireActor(request);
    const { include_archived } = z.object({ include_archived: z.stringbool().default(false) }).parse(request.query);
    return { data: (await service.list({ includeArchived: include_archived })).map(serializePlan) };
  });

  app.get('/api/plans/:id', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    const [plan, history] = await Promise.all([service.get(id), service.priceHistory(id)]);
    return { ...serializePlan(plan), price_history: history.map(serializePrice) };
  });

  app.post('/api/plans', async (request, reply) => {
    const { actor } = requireActor(request);
    const plan = await service.create(actor, createPlanSchema.parse(request.body));
    return reply.status(201).send(serializePlan(plan));
  });

  app.patch('/api/plans/:id', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializePlan(await service.update(actor, id, updatePlanSchema.parse(request.body)));
  });

  app.put('/api/plans/:id/price', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializePlan(await service.changePrice(actor, id, priceInputSchema.parse(request.body)));
  });

  app.post('/api/plans/:id/duplicate', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return reply.status(201).send(serializePlan(await service.duplicate(actor, id)));
  });

  app.post('/api/plans/:id/archive', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializePlan(await service.setArchived(actor, id, true));
  });

  app.post('/api/plans/:id/unarchive', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializePlan(await service.setArchived(actor, id, false));
  });

  app.put('/api/plan-order', async (request, reply) => {
    const { actor } = requireActor(request);
    await service.reorder(actor, reorderSchema.parse(request.body).plan_ids);
    return reply.status(204).send();
  });
}
