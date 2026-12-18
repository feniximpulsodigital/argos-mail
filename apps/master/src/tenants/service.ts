/**
 * Clientes (seção 3.2): cadastro, modos de cobrança e ciclo de vida. Toda mudança de estado ou de
 * modo de cobrança fica em `tenant_events` com autor e motivo, além do audit log.
 */
import type { Clock } from '@argos/shared/dates';
import { validateDocument } from '@argos/shared/documents';
import { uuidv7 } from '@argos/shared/ids';
import { validateSlug, type SlugProblem } from '@argos/shared/slugs';
import { problems } from '@argos/server-kit';
import { and, desc, eq, ilike, lt, or, type SQL } from 'drizzle-orm';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { plans, silos, tenantEvents, tenants, type PostalAddress } from '../db/schema.ts';
import { currentPriceVersion } from '../plans/service.ts';
import type { AddressInput, BillingInput, CreateTenantInput, ListTenantsQuery, UpdateTenantInput } from './schemas.ts';
import { assertTransition, InvalidTransitionError, type TenantStatus } from './state-machine.ts';

export type TenantRow = typeof tenants.$inferSelect;
export type TenantEventRow = typeof tenantEvents.$inferSelect;

const SLUG_MESSAGES: Record<SlugProblem, string> = {
  too_short: 'O subdomínio precisa ter pelo menos 3 caracteres.',
  too_long: 'O subdomínio pode ter no máximo 32 caracteres.',
  invalid_characters: 'Use só letras minúsculas sem acento, números e hífen.',
  invalid_hyphens: 'O hífen não pode estar no começo, no fim nem repetido.',
  reserved: 'Este subdomínio é reservado.',
};

export type SlugAvailability = { available: true; slug: string } | { available: false; reason: string };

function toAddress(input: AddressInput): PostalAddress {
  return {
    postalCode: input.postal_code,
    street: input.street,
    number: input.number,
    complement: input.complement,
    district: input.district,
    city: input.city,
    state: input.state,
  };
}

function billingColumns(billing: BillingInput) {
  return {
    billingMode: billing.mode,
    customPriceCents: billing.mode === 'custom_price' ? billing.custom_price_cents : null,
    discount: billing.mode === 'discount' ? billing.discount : null,
    courtesyEndsAt: billing.mode === 'courtesy' && billing.ends_at ? new Date(billing.ends_at) : null,
    courtesyEndAction: billing.mode === 'courtesy' ? billing.end_action : null,
  };
}

function normalizedDocument(input: string): { type: 'cpf' | 'cnpj'; value: string } {
  const result = validateDocument(input);
  if (!result.ok) {
    throw problems.unprocessable('CPF/CNPJ inválido.', [
      { path: 'document', message: result.problem === 'invalid_format' ? 'formato inválido' : 'dígitos inválidos' },
    ]);
  }
  return { type: result.type, value: result.value };
}

export interface TenantsServiceDeps {
  db: Database;
  clock: Clock;
  /** Chamado depois que um tenant entra em `provisioning` (enfileira o provisionamento). */
  requestProvisioning: (tenantId: string) => Promise<void>;
}

export class TenantsService {
  readonly #deps: TenantsServiceDeps;

  constructor(deps: TenantsServiceDeps) {
    this.#deps = deps;
  }

  async checkSlug(input: string, executor: DbExecutor = this.#deps.db): Promise<SlugAvailability> {
    const result = validateSlug(input);
    if (!result.ok) return { available: false, reason: SLUG_MESSAGES[result.problem] };
    const taken = await executor.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, result.slug));
    if (taken.length > 0) return { available: false, reason: 'Este subdomínio já está em uso.' };
    return { available: true, slug: result.slug };
  }

  async list(query: ListTenantsQuery) {
    const filters: SQL[] = [];
    if (query.status) filters.push(eq(tenants.status, query.status));
    if (query.q) {
      const like = `%${query.q.replaceAll(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const search = or(
        ilike(tenants.slug, like),
        ilike(tenants.legalName, like),
        ilike(tenants.displayName, like),
        ilike(tenants.document, like),
        ilike(tenants.contactEmail, like),
      );
      if (search) filters.push(search);
    }
    if (query.cursor) filters.push(lt(tenants.id, query.cursor));
    const rows = await this.#deps.db
      .select({ tenant: tenants, planName: plans.name })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .where(and(...filters))
      .orderBy(desc(tenants.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page,
      nextCursor: rows.length > query.limit ? (page.at(-1)?.tenant.id ?? null) : null,
    };
  }

  async get(id: string) {
    const { db } = this.#deps;
    const rows = await db
      .select({ tenant: tenants, plan: plans })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .where(eq(tenants.id, id));
    const row = rows[0];
    if (!row) throw problems.notFound('Cliente não encontrado.');
    const [silo, events] = await Promise.all([
      db.query.silos.findFirst({ where: eq(silos.tenantId, id) }),
      db
        .select()
        .from(tenantEvents)
        .where(eq(tenantEvents.tenantId, id))
        .orderBy(desc(tenantEvents.createdAt))
        .limit(200),
    ]);
    return { ...row, silo: silo ?? null, events };
  }

  /**
   * Criação manual pelo dono. Em cortesia o provisionamento começa na hora (seção 3.3); nos outros
   * modos o tenant aguarda o primeiro pagamento (Asaas, Fase 3).
   */
  async create(actor: Actor, input: CreateTenantInput): Promise<TenantRow> {
    const { db } = this.#deps;
    await requirePermission(db, actor, 'tenants.write', { action: 'tenants.create', details: { slug: input.slug } });
    if (input.billing.mode !== 'standard' && !input.billing_reason) {
      throw problems.unprocessable('Informe o motivo do modo de cobrança.', [
        { path: 'billing_reason', message: 'obrigatório quando o modo não é o padrão' },
      ]);
    }
    const document = normalizedDocument(input.document);
    const status: TenantStatus = input.billing.mode === 'courtesy' ? 'provisioning' : 'pending_payment';

    const tenant = await db.transaction(async (tx) => {
      const slug = await this.checkSlug(input.slug, tx);
      if (!slug.available) throw problems.unprocessable(slug.reason, [{ path: 'slug', message: slug.reason }]);
      const { price } = await currentPriceVersion(tx, input.plan_id);
      const id = uuidv7();
      const [row] = await tx
        .insert(tenants)
        .values({
          id,
          slug: slug.slug,
          legalName: input.legal_name,
          displayName: input.display_name,
          documentType: document.type,
          document: document.value,
          municipalRegistration: input.municipal_registration ?? null,
          address: toAddress(input.address),
          contactName: input.contact_name,
          contactEmail: input.contact_email,
          billingEmail: input.billing_email,
          phone: input.phone ?? null,
          customDomain: input.custom_domain ?? null,
          planId: input.plan_id,
          priceVersionId: price.id,
          billingCycle: input.billing_cycle,
          ...billingColumns(input.billing),
          status,
          origin: 'manual',
          createdByUserId: actorUserId(actor),
        })
        .onConflictDoNothing({ target: tenants.slug })
        .returning();
      if (!row) throw problems.conflict('Este subdomínio acabou de ser usado por outro cliente.');

      const reason = input.billing_reason ?? 'Cadastro manual';
      await this.#event(tx, actor, id, { kind: 'status_change', toStatus: status, reason, data: { origin: 'manual' } });
      if (input.billing.mode !== 'standard') {
        await this.#event(tx, actor, id, { kind: 'billing_mode_change', reason, data: { billing: input.billing } });
      }
      await recordAudit(tx, actor, {
        action: 'tenants.create',
        targetType: 'tenant',
        targetId: id,
        details: { slug: slug.slug, billing_mode: input.billing.mode, status },
      });
      return row;
    });

    if (status === 'provisioning') await this.#deps.requestProvisioning(tenant.id);
    return tenant;
  }

  async update(actor: Actor, id: string, input: UpdateTenantInput): Promise<TenantRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'tenants.write', {
      action: 'tenants.update',
      targetType: 'tenant',
      targetId: id,
    });
    const document = input.document !== undefined ? normalizedDocument(input.document) : undefined;
    const [row] = await db
      .update(tenants)
      .set({
        ...(input.legal_name !== undefined && { legalName: input.legal_name }),
        ...(input.display_name !== undefined && { displayName: input.display_name }),
        ...(document && { documentType: document.type, document: document.value }),
        ...(input.municipal_registration !== undefined && { municipalRegistration: input.municipal_registration }),
        ...(input.address !== undefined && { address: toAddress(input.address) }),
        ...(input.contact_name !== undefined && { contactName: input.contact_name }),
        ...(input.contact_email !== undefined && { contactEmail: input.contact_email }),
        ...(input.billing_email !== undefined && { billingEmail: input.billing_email }),
        ...(input.phone !== undefined && { phone: input.phone }),
        ...(input.custom_domain !== undefined && { customDomain: input.custom_domain }),
        updatedAt: clock.now(),
      })
      .where(eq(tenants.id, id))
      .returning();
    if (!row) throw problems.notFound('Cliente não encontrado.');
    await recordAudit(db, actor, {
      action: 'tenants.update',
      targetType: 'tenant',
      targetId: id,
      details: { fields: Object.keys(input) },
    });
    return row;
  }

  /** Muda o modo de cobrança com autor e motivo. Uma cortesia pode virar paga a qualquer momento. */
  async changeBilling(actor: Actor, id: string, billing: BillingInput, reason: string): Promise<TenantRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'tenants.write', {
      action: 'tenants.change_billing',
      targetType: 'tenant',
      targetId: id,
    });
    return db.transaction(async (tx) => {
      const current = await this.#lock(tx, id);
      const [row] = await tx
        .update(tenants)
        .set({ ...billingColumns(billing), updatedAt: clock.now() })
        .where(eq(tenants.id, id))
        .returning();
      if (!row) throw problems.notFound('Cliente não encontrado.');
      await this.#event(tx, actor, id, {
        kind: 'billing_mode_change',
        reason,
        data: { from: current.billingMode, billing },
      });
      await recordAudit(tx, actor, {
        action: 'tenants.change_billing',
        targetType: 'tenant',
        targetId: id,
        details: { from: current.billingMode, to: billing.mode, reason },
      });
      return row;
    });
  }

  /**
   * Transição de estado validada pela máquina de estados, com autor e motivo. O próprio sistema usa
   * este método (ex.: provisionamento concluído → `active`).
   */
  async transition(actor: Actor, id: string, to: TenantStatus, reason: string): Promise<TenantRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'tenants.status', {
      action: 'tenants.transition',
      targetType: 'tenant',
      targetId: id,
      details: { to },
    });
    const row = await db.transaction(async (tx) => {
      const current = await this.#lock(tx, id);
      try {
        assertTransition(current.status, to);
      } catch (error) {
        if (error instanceof InvalidTransitionError) {
          throw problems.conflict(`Não é possível passar de "${current.status}" para "${to}".`);
        }
        throw error;
      }
      const [updated] = await tx
        .update(tenants)
        .set({ status: to, updatedAt: clock.now() })
        .where(eq(tenants.id, id))
        .returning();
      if (!updated) throw problems.notFound('Cliente não encontrado.');
      await this.#event(tx, actor, id, { kind: 'status_change', fromStatus: current.status, toStatus: to, reason });
      await recordAudit(tx, actor, {
        action: 'tenants.transition',
        targetType: 'tenant',
        targetId: id,
        details: { from: current.status, to, reason },
      });
      return updated;
    });
    if (to === 'provisioning') await this.#deps.requestProvisioning(id);
    return row;
  }

  async addNote(actor: Actor, id: string, text: string): Promise<void> {
    const { db } = this.#deps;
    await db.transaction(async (tx) => {
      await this.#lock(tx, id);
      await this.#event(tx, actor, id, { kind: 'note', reason: text });
    });
  }

  /** Registro de um passo de provisionamento no histórico do cliente. */
  async recordProvisioningEvent(actor: Actor, id: string, reason: string, data?: Record<string, unknown>) {
    await this.#event(this.#deps.db, actor, id, { kind: 'provisioning', reason, ...(data ? { data } : {}) });
  }

  async #lock(tx: DbExecutor, id: string): Promise<TenantRow> {
    const [row] = await tx.select().from(tenants).where(eq(tenants.id, id)).for('update');
    if (!row) throw problems.notFound('Cliente não encontrado.');
    return row;
  }

  async #event(
    executor: DbExecutor,
    actor: Actor,
    tenantId: string,
    event: {
      kind: TenantEventRow['kind'];
      reason: string;
      fromStatus?: TenantStatus;
      toStatus?: TenantStatus;
      data?: Record<string, unknown>;
    },
  ): Promise<void> {
    await executor.insert(tenantEvents).values({
      id: uuidv7(),
      tenantId,
      kind: event.kind,
      fromStatus: event.fromStatus ?? null,
      toStatus: event.toStatus ?? null,
      actorUserId: actorUserId(actor),
      actorLabel: actor.label,
      reason: event.reason,
      data: event.data ?? null,
    });
  }
}
