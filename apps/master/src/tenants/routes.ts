import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import {
  changeBillingSchema,
  createTenantSchema,
  listTenantsQuery,
  noteSchema,
  transitionSchema,
  updateTenantSchema,
} from './schemas.ts';
import type { TenantEventRow, TenantRow, TenantsService } from './service.ts';
import { allowedTransitions } from './state-machine.ts';

const idParams = z.object({ id: z.uuid() });
const iso = (value: Date | null) => value?.toISOString() ?? null;

export function serializeTenant(tenant: TenantRow) {
  return {
    id: tenant.id,
    slug: tenant.slug,
    legal_name: tenant.legalName,
    display_name: tenant.displayName,
    document_type: tenant.documentType,
    document: tenant.document,
    municipal_registration: tenant.municipalRegistration,
    address: {
      postal_code: tenant.address.postalCode,
      street: tenant.address.street,
      number: tenant.address.number,
      complement: tenant.address.complement ?? null,
      district: tenant.address.district,
      city: tenant.address.city,
      state: tenant.address.state,
    },
    contact_name: tenant.contactName,
    contact_email: tenant.contactEmail,
    billing_email: tenant.billingEmail,
    phone: tenant.phone,
    custom_domain: tenant.customDomain,
    plan_id: tenant.planId,
    price_version_id: tenant.priceVersionId,
    billing_cycle: tenant.billingCycle,
    billing: {
      mode: tenant.billingMode,
      custom_price_cents: tenant.customPriceCents,
      discount: tenant.discount,
      courtesy_ends_at: iso(tenant.courtesyEndsAt),
      courtesy_end_action: tenant.courtesyEndAction,
    },
    status: tenant.status,
    allowed_transitions: allowedTransitions(tenant.status),
    origin: tenant.origin,
    created_at: tenant.createdAt.toISOString(),
    updated_at: tenant.updatedAt.toISOString(),
  };
}

function serializeEvent(event: TenantEventRow) {
  return {
    id: event.id,
    kind: event.kind,
    from_status: event.fromStatus,
    to_status: event.toStatus,
    actor: event.actorLabel,
    reason: event.reason,
    data: event.data,
    created_at: event.createdAt.toISOString(),
  };
}

export function registerTenantRoutes(app: FastifyInstance, service: TenantsService): void {
  app.get('/api/tenants', async (request) => {
    requireActor(request);
    const page = await service.list(listTenantsQuery.parse(request.query));
    return {
      data: page.data.map((row) => ({ ...serializeTenant(row.tenant), plan_name: row.planName })),
      next_cursor: page.nextCursor,
    };
  });

  app.get('/api/tenant-slugs/:slug', async (request) => {
    requireActor(request);
    const { slug } = z.object({ slug: z.string().max(64) }).parse(request.params);
    return service.checkSlug(slug);
  });

  app.get('/api/tenants/:id', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    const detail = await service.get(id);
    return {
      ...serializeTenant(detail.tenant),
      plan: { id: detail.plan.id, name: detail.plan.name, slug: detail.plan.slug },
      silo: detail.silo && {
        project_name: detail.silo.projectName,
        public_url: detail.silo.publicUrl,
        engine_image: detail.silo.engineImage,
        engine_version: detail.silo.engineVersion,
        last_health: detail.silo.lastHealth,
        last_health_ok: detail.silo.lastHealthOk,
        last_health_at: iso(detail.silo.lastHealthAt),
        last_heartbeat_at: iso(detail.silo.lastHeartbeatAt),
      },
      events: detail.events.map(serializeEvent),
    };
  });

  app.post('/api/tenants', async (request, reply) => {
    const { actor } = requireActor(request);
    const tenant = await service.create(actor, createTenantSchema.parse(request.body));
    return reply.status(201).send(serializeTenant(tenant));
  });

  app.patch('/api/tenants/:id', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return serializeTenant(await service.update(actor, id, updateTenantSchema.parse(request.body)));
  });

  app.put('/api/tenants/:id/billing', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = changeBillingSchema.parse(request.body);
    return serializeTenant(await service.changeBilling(actor, id, body.billing, body.reason));
  });

  app.post('/api/tenants/:id/transitions', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = transitionSchema.parse(request.body);
    return serializeTenant(await service.transition(actor, id, body.to, body.reason));
  });

  app.post('/api/tenants/:id/notes', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    await service.addNote(actor, id, noteSchema.parse(request.body).text);
    return reply.status(201).send({ ok: true });
  });
}
