/**
 * Planos (seção 3.6). Preço nunca é editado no lugar: cada mudança cria uma nova versão em
 * `plan_price_versions`, e cada tenant continua apontando para a versão que assinou. Limites e
 * recursos valem para todos na hora.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, asc, desc, eq, max, sql } from 'drizzle-orm';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { planPriceVersions, plans, tenants } from '../db/schema.ts';
import type { CreatePlanInput, PriceInput, UpdatePlanInput } from './schemas.ts';
import { SEED_PLANS } from './seed.ts';

export type PlanRow = typeof plans.$inferSelect;
export type PriceVersionRow = typeof planPriceVersions.$inferSelect;

export interface PlanView extends PlanRow {
  price: PriceVersionRow;
  activeTenants: number;
}

function planColumns(input: UpdatePlanInput) {
  return {
    ...(input.slug !== undefined && { slug: input.slug }),
    ...(input.name !== undefined && { name: input.name }),
    ...(input.description !== undefined && { description: input.description }),
    ...(input.benefits !== undefined && { benefits: input.benefits }),
    ...(input.visibility !== undefined && { visibility: input.visibility }),
    ...(input.highlighted !== undefined && { highlighted: input.highlighted }),
    ...(input.trial_days !== undefined && { trialDays: input.trial_days }),
    ...(input.limits !== undefined && { limits: input.limits }),
    ...(input.features !== undefined && { features: input.features }),
    ...(input.overage !== undefined && { overage: input.overage }),
    ...(input.resources !== undefined && { resources: input.resources }),
    ...(input.sending_rate_per_second !== undefined && { sendingRatePerSecond: input.sending_rate_per_second }),
  };
}

export interface PlanHooks {
  /** Limites, recursos ou excedente mudaram: o master reaplica nos silos do plano. */
  onPlanUpdated?: (planId: string) => Promise<void>;
}

const LIMIT_FIELDS = ['limits', 'features', 'overage', 'resources', 'sending_rate_per_second'] as const;

export class PlansService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #hooks: PlanHooks;

  constructor(db: Database, clock: Clock, hooks: PlanHooks = {}) {
    this.#db = db;
    this.#clock = clock;
    this.#hooks = hooks;
  }

  async list(options: { includeArchived?: boolean } = {}): Promise<PlanView[]> {
    const rows = await this.#db
      .select({
        plan: plans,
        price: planPriceVersions,
        activeTenants: sql<number>`(select count(*)::int from ${tenants} where ${tenants.planId} = ${plans.id} and ${tenants.status} not in ('canceled', 'deleted'))`,
      })
      .from(plans)
      .innerJoin(planPriceVersions, eq(planPriceVersions.id, plans.currentPriceVersionId))
      .where(options.includeArchived ? undefined : eq(plans.status, 'active'))
      .orderBy(asc(plans.sortOrder), asc(plans.createdAt));
    return rows.map((row) => ({ ...row.plan, price: row.price, activeTenants: row.activeTenants }));
  }

  async get(id: string): Promise<PlanView> {
    const plan = (await this.list({ includeArchived: true })).find((p) => p.id === id);
    if (!plan) throw problems.notFound('Plano não encontrado.');
    return plan;
  }

  async priceHistory(planId: string): Promise<PriceVersionRow[]> {
    return this.#db
      .select()
      .from(planPriceVersions)
      .where(eq(planPriceVersions.planId, planId))
      .orderBy(desc(planPriceVersions.version));
  }

  async create(actor: Actor, input: CreatePlanInput): Promise<PlanView> {
    await requirePermission(this.#db, actor, 'plans.write', { action: 'plans.create', details: { slug: input.slug } });
    const id = await this.#db.transaction(async (tx) => this.#insert(tx, actor, input));
    return this.get(id);
  }

  async update(actor: Actor, id: string, input: UpdatePlanInput): Promise<PlanView> {
    await requirePermission(this.#db, actor, 'plans.write', {
      action: 'plans.update',
      targetType: 'plan',
      targetId: id,
    });
    const columns = planColumns(input);
    if (Object.keys(columns).length > 0) {
      await this.#assertSlugFree(this.#db, input.slug, id);
      const updated = await this.#db
        .update(plans)
        .set({ ...columns, updatedAt: this.#clock.now() })
        .where(eq(plans.id, id))
        .returning({ id: plans.id });
      if (updated.length === 0) throw problems.notFound('Plano não encontrado.');
      await recordAudit(this.#db, actor, {
        action: 'plans.update',
        targetType: 'plan',
        targetId: id,
        details: { fields: Object.keys(input) },
      });
      if (LIMIT_FIELDS.some((field) => input[field] !== undefined)) await this.#hooks.onPlanUpdated?.(id);
    }
    return this.get(id);
  }

  /** Novo preço = nova versão. Quem já assina continua na versão antiga (seção 3.6). */
  async changePrice(actor: Actor, id: string, input: PriceInput): Promise<PlanView> {
    await requirePermission(this.#db, actor, 'plans.write', {
      action: 'plans.change_price',
      targetType: 'plan',
      targetId: id,
    });
    await this.#db.transaction(async (tx) => {
      // Trava o plano para duas mudanças simultâneas não gerarem o mesmo número de versão.
      const locked = await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, id)).for('update');
      if (locked.length === 0) throw problems.notFound('Plano não encontrado.');
      const versionId = await this.#addPriceVersion(tx, actor, id, input);
      await tx
        .update(plans)
        .set({ currentPriceVersionId: versionId, updatedAt: this.#clock.now() })
        .where(eq(plans.id, id));
      await recordAudit(tx, actor, {
        action: 'plans.change_price',
        targetType: 'plan',
        targetId: id,
        details: { monthly_cents: input.monthly_cents, yearly_cents: input.yearly_cents },
      });
    });
    return this.get(id);
  }

  /** Cópia do plano (privada, com sufixo no slug), começando na versão 1 do preço atual. */
  async duplicate(actor: Actor, id: string): Promise<PlanView> {
    await requirePermission(this.#db, actor, 'plans.write', {
      action: 'plans.duplicate',
      targetType: 'plan',
      targetId: id,
    });
    const source = await this.get(id);
    let slug = `${source.slug}-copia`;
    for (let n = 2; await this.#slugTaken(this.#db, slug); n++) slug = `${source.slug}-copia-${String(n)}`;
    const newId = await this.#db.transaction(async (tx) =>
      this.#insert(tx, actor, {
        slug,
        name: `${source.name} (cópia)`,
        description: source.description,
        benefits: source.benefits,
        visibility: 'private',
        highlighted: false,
        trial_days: source.trialDays,
        limits: source.limits,
        features: source.features,
        overage: source.overage,
        resources: source.resources,
        sending_rate_per_second: source.sendingRatePerSecond,
        monthly_cents: source.price.monthlyCents,
        yearly_cents: source.price.yearlyCents,
      }),
    );
    return this.get(newId);
  }

  /** Arquivar tira o plano do site e de novas vendas; quem já assina continua nele. */
  async setArchived(actor: Actor, id: string, archived: boolean): Promise<PlanView> {
    const action = archived ? 'plans.archive' : 'plans.unarchive';
    await requirePermission(this.#db, actor, 'plans.write', { action, targetType: 'plan', targetId: id });
    const updated = await this.#db
      .update(plans)
      .set({ status: archived ? 'archived' : 'active', updatedAt: this.#clock.now() })
      .where(eq(plans.id, id))
      .returning({ id: plans.id });
    if (updated.length === 0) throw problems.notFound('Plano não encontrado.');
    await recordAudit(this.#db, actor, { action, targetType: 'plan', targetId: id });
    return this.get(id);
  }

  async reorder(actor: Actor, planIds: string[]): Promise<void> {
    await requirePermission(this.#db, actor, 'plans.write', { action: 'plans.reorder' });
    await this.#db.transaction(async (tx) => {
      for (const [index, id] of planIds.entries()) {
        await tx.update(plans).set({ sortOrder: index }).where(eq(plans.id, id));
      }
      await recordAudit(tx, actor, { action: 'plans.reorder', details: { plan_ids: planIds } });
    });
  }

  /** Cria os planos da semente que ainda não existem (pelo slug). Seguro para rodar a cada boot. */
  async seed(actor: Actor): Promise<number> {
    let created = 0;
    for (const input of SEED_PLANS) {
      const inserted = await this.#db.transaction(async (tx) => {
        if (await this.#slugTaken(tx, input.slug)) return false;
        await this.#insert(tx, actor, input);
        return true;
      });
      if (inserted) created++;
    }
    return created;
  }

  async #insert(tx: DbExecutor, actor: Actor, input: CreatePlanInput): Promise<string> {
    await this.#assertSlugFree(tx, input.slug);
    const id = uuidv7();
    const [last] = await tx.select({ value: max(plans.sortOrder) }).from(plans);
    await tx.insert(plans).values({
      id,
      slug: input.slug,
      name: input.name,
      description: input.description,
      benefits: input.benefits,
      visibility: input.visibility,
      highlighted: input.highlighted,
      trialDays: input.trial_days,
      sortOrder: (last?.value ?? -1) + 1,
      limits: input.limits,
      features: input.features,
      overage: input.overage,
      resources: input.resources,
      sendingRatePerSecond: input.sending_rate_per_second,
    });
    const versionId = await this.#addPriceVersion(tx, actor, id, input);
    await tx.update(plans).set({ currentPriceVersionId: versionId }).where(eq(plans.id, id));
    await recordAudit(tx, actor, {
      action: 'plans.create',
      targetType: 'plan',
      targetId: id,
      details: { slug: input.slug },
    });
    return id;
  }

  async #addPriceVersion(tx: DbExecutor, actor: Actor, planId: string, input: PriceInput): Promise<string> {
    const [last] = await tx
      .select({ value: max(planPriceVersions.version) })
      .from(planPriceVersions)
      .where(eq(planPriceVersions.planId, planId));
    const id = uuidv7();
    await tx.insert(planPriceVersions).values({
      id,
      planId,
      version: (last?.value ?? 0) + 1,
      monthlyCents: input.monthly_cents,
      yearlyCents: input.yearly_cents,
      createdByUserId: actorUserId(actor),
    });
    return id;
  }

  async #slugTaken(executor: DbExecutor, slug: string, exceptId?: string): Promise<boolean> {
    const rows = await executor.select({ id: plans.id }).from(plans).where(eq(plans.slug, slug));
    return rows.some((row) => row.id !== exceptId);
  }

  async #assertSlugFree(executor: DbExecutor, slug: string | undefined, exceptId?: string): Promise<void> {
    if (slug !== undefined && (await this.#slugTaken(executor, slug, exceptId))) {
      throw problems.conflict(`Já existe um plano com o identificador "${slug}".`);
    }
  }
}

/** Versão de preço vigente de um plano ativo (usada ao criar um tenant). */
export async function currentPriceVersion(
  executor: DbExecutor,
  planId: string,
): Promise<{ plan: PlanRow; price: PriceVersionRow }> {
  const rows = await executor
    .select({ plan: plans, price: planPriceVersions })
    .from(plans)
    .innerJoin(planPriceVersions, eq(planPriceVersions.id, plans.currentPriceVersionId))
    .where(and(eq(plans.id, planId), eq(plans.status, 'active')));
  const row = rows[0];
  if (!row) throw problems.unprocessable('Plano inexistente ou arquivado.');
  return row;
}
