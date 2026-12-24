/**
 * "Migrar assinantes" (seção 3.6). Editar o preço cria uma versão nova e não mexe em quem já assina;
 * com esta ação o dono leva os assinantes das versões antigas para a versão atual:
 *
 * 1. agendar: avisa cada cliente afetado por email, com `notice_days` de antecedência (padrão 30);
 * 2. no dia (job diário): troca a versão de preço do tenant e atualiza o valor da assinatura no Asaas.
 *
 * Afetados: clientes do plano numa versão **mais antiga** que a escolhida, em modo padrão ou desconto
 * (preço personalizado e cortesia não dependem da tabela). Quem entrou depois do agendamento já está na
 * versão nova; ninguém é levado para uma versão mais antiga do que a que já tem.
 */
import { effectivePriceCents } from '@argos/shared/billing';
import { addDays, toCalendarDate, type CalendarDate, type Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, inArray, lt, lte } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { planPriceVersions, plans, priceMigrations, tenantEvents, tenants } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import { currentPriceVersion } from '../plans/service.ts';
import { priceChangeNoticeEmail } from './emails.ts';
import { billingActor } from './lifecycle.ts';
import { termsOf, type BillingService, type TenantRow } from './service.ts';

export const DEFAULT_NOTICE_DAYS = 30;

export const priceMigrationSchema = z.object({
  notice_days: z.int().min(0).max(365).default(DEFAULT_NOTICE_DAYS),
});
export type PriceMigrationInput = z.infer<typeof priceMigrationSchema>;

export interface PriceMigrationDeps {
  db: Database;
  clock: Clock;
  billing: BillingService;
  alerts: AlertsService;
  mailer: Mailer;
}

type PriceVersionRow = typeof planPriceVersions.$inferSelect;
type MigrationRow = typeof priceMigrations.$inferSelect;

const MIGRATABLE_STATUSES = ['pending_payment', 'provisioning', 'active', 'suspended'] as const;

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function migrationView(row: MigrationRow, toVersion: number) {
  return {
    id: row.id,
    plan_id: row.planId,
    to_price_version_id: row.toPriceVersionId,
    to_version: toVersion,
    notice_days: row.noticeDays,
    effective_on: row.effectiveOn,
    status: row.status,
    notified_count: row.notifiedCount,
    applied_count: row.appliedCount,
    failed_count: row.failedCount,
    created_at: row.createdAt.toISOString(),
    applied_at: row.appliedAt?.toISOString() ?? null,
    canceled_at: row.canceledAt?.toISOString() ?? null,
  };
}

export class PriceMigrationService {
  readonly #deps: PriceMigrationDeps;

  constructor(deps: PriceMigrationDeps) {
    this.#deps = deps;
  }

  #today(): CalendarDate {
    return toCalendarDate(this.#deps.clock.now());
  }

  /** Clientes do plano numa versão de preço anterior à `target`. */
  async #affected(planId: string, target: PriceVersionRow): Promise<TenantRow[]> {
    const rows = await this.#deps.db
      .select({ tenant: tenants })
      .from(tenants)
      .innerJoin(planPriceVersions, eq(planPriceVersions.id, tenants.priceVersionId))
      .where(
        and(
          eq(tenants.planId, planId),
          lt(planPriceVersions.version, target.version),
          inArray(tenants.status, [...MIGRATABLE_STATUSES]),
          inArray(tenants.billingMode, ['standard', 'discount']),
        ),
      );
    return rows.map((row) => row.tenant);
  }

  async #version(id: string): Promise<PriceVersionRow> {
    const [version] = await this.#deps.db.select().from(planPriceVersions).where(eq(planPriceVersions.id, id));
    if (!version) throw problems.notFound('Versão de preço não encontrada.');
    return version;
  }

  /** Quantos clientes seriam migrados para o preço atual do plano (para o painel mostrar antes). */
  async preview(planId: string) {
    const { price } = await currentPriceVersion(this.#deps.db, planId);
    const affected = await this.#affected(planId, price);
    return { to_price_version_id: price.id, to_version: price.version, affected: affected.length };
  }

  async list(planId: string) {
    const rows = await this.#deps.db
      .select({ migration: priceMigrations, version: planPriceVersions.version })
      .from(priceMigrations)
      .innerJoin(planPriceVersions, eq(planPriceVersions.id, priceMigrations.toPriceVersionId))
      .where(eq(priceMigrations.planId, planId))
      .orderBy(desc(priceMigrations.createdAt));
    return rows.map((row) => migrationView(row.migration, row.version));
  }

  async schedule(actor: Actor, planId: string, input: PriceMigrationInput) {
    const { db, clock, billing, mailer } = this.#deps;
    await requirePermission(db, actor, 'plans.write', {
      action: 'plans.migrate_subscribers',
      targetType: 'plan',
      targetId: planId,
    });
    const { plan, price } = await currentPriceVersion(db, planId);
    const [pending] = await db
      .select({ id: priceMigrations.id })
      .from(priceMigrations)
      .where(and(eq(priceMigrations.planId, planId), eq(priceMigrations.status, 'scheduled')));
    if (pending) throw problems.conflict('Já existe uma migração agendada para este plano. Cancele-a antes.');
    const affected = await this.#affected(planId, price);
    if (affected.length === 0) {
      throw problems.unprocessable('Nenhum assinante está numa versão de preço anterior à atual.');
    }
    const effectiveOn = addDays(this.#today(), input.notice_days);
    const id = uuidv7();
    await db.transaction(async (tx) => {
      await tx.insert(priceMigrations).values({
        id,
        planId,
        toPriceVersionId: price.id,
        noticeDays: input.notice_days,
        effectiveOn,
        notifiedCount: affected.length,
        createdByUserId: actorUserId(actor),
        createdAt: clock.now(),
      });
      await recordAudit(tx, actor, {
        action: 'plans.migrate_subscribers',
        targetType: 'plan',
        targetId: planId,
        details: { to_version: price.version, notice_days: input.notice_days, affected: affected.length },
      });
    });

    for (const tenant of affected) {
      const oldValue = await billing.cycleValueCents(tenant);
      const newValue = effectivePriceCents(
        tenant.billingCycle === 'yearly' ? price.yearlyCents : price.monthlyCents,
        termsOf(tenant),
        tenant.discountCyclesUsed,
      );
      await mailer.send(
        priceChangeNoticeEmail({
          to: tenant.billingEmail,
          name: tenant.contactName,
          company: tenant.displayName,
          planName: plan.name,
          cycle: tenant.billingCycle,
          oldValueCents: oldValue,
          newValueCents: newValue,
          effectiveOn,
        }),
      );
      await db.insert(tenantEvents).values({
        id: uuidv7(),
        tenantId: tenant.id,
        kind: 'billing',
        actorUserId: actorUserId(actor),
        actorLabel: actor.label,
        reason: `Aviso de novo preço do plano ${plan.name} a partir de ${effectiveOn}`,
        data: { price_migration_id: id, old_cents: oldValue, new_cents: newValue },
        createdAt: clock.now(),
      });
    }

    // Sem antecedência: aplica já (o job diário só passaria amanhã).
    if (input.notice_days === 0) await this.applyDue();
    const [row] = await db.select().from(priceMigrations).where(eq(priceMigrations.id, id));
    if (!row) throw problems.notFound('Migração não encontrada.');
    return migrationView(row, price.version);
  }

  async cancel(actor: Actor, id: string) {
    const { db, clock } = this.#deps;
    const [row] = await db.select().from(priceMigrations).where(eq(priceMigrations.id, id));
    if (!row) throw problems.notFound('Migração não encontrada.');
    await requirePermission(db, actor, 'plans.write', {
      action: 'plans.cancel_migration',
      targetType: 'plan',
      targetId: row.planId,
    });
    if (row.status !== 'scheduled') throw problems.conflict('Só uma migração agendada pode ser cancelada.');
    const [updated] = await db
      .update(priceMigrations)
      .set({ status: 'canceled', canceledAt: clock.now() })
      .where(and(eq(priceMigrations.id, id), eq(priceMigrations.status, 'scheduled')))
      .returning();
    if (!updated) throw problems.conflict('Só uma migração agendada pode ser cancelada.');
    await recordAudit(db, actor, {
      action: 'plans.cancel_migration',
      targetType: 'plan',
      targetId: row.planId,
      details: { price_migration_id: id },
    });
    return migrationView(updated, (await this.#version(updated.toPriceVersionId)).version);
  }

  /** Job diário: aplica as migrações cujo dia chegou. Idempotente (cada uma só é aplicada uma vez). */
  async applyDue(): Promise<number> {
    const { db, clock, billing, alerts } = this.#deps;
    const due = await db
      .select()
      .from(priceMigrations)
      .where(and(eq(priceMigrations.status, 'scheduled'), lte(priceMigrations.effectiveOn, this.#today())));
    let migrated = 0;
    for (const migration of due) {
      // Reivindica a migração antes de mexer nos clientes: dois jobs simultâneos não aplicam em dobro.
      const [claimed] = await db
        .update(priceMigrations)
        .set({ status: 'applied', appliedAt: clock.now() })
        .where(and(eq(priceMigrations.id, migration.id), eq(priceMigrations.status, 'scheduled')))
        .returning();
      if (!claimed) continue;
      const target = await this.#version(migration.toPriceVersionId);
      const [plan] = await db.select({ name: plans.name }).from(plans).where(eq(plans.id, migration.planId));
      let applied = 0;
      let failed = 0;
      for (const tenant of await this.#affected(migration.planId, target)) {
        await db.transaction(async (tx) => {
          await tx
            .update(tenants)
            .set({ priceVersionId: target.id, updatedAt: clock.now() })
            .where(eq(tenants.id, tenant.id));
          await tx.insert(tenantEvents).values({
            id: uuidv7(),
            tenantId: tenant.id,
            kind: 'billing',
            actorUserId: null,
            actorLabel: billingActor.label,
            reason: `Novo preço do plano ${plan?.name ?? ''} (versão ${String(target.version)}) aplicado`,
            data: { price_migration_id: migration.id, from_price_version_id: tenant.priceVersionId },
            createdAt: clock.now(),
          });
        });
        try {
          await billing.syncSubscriptionValue(billingActor, tenant.id, 'Migração de preço do plano');
          await alerts.resolveKey(`billing_sync:price_migration:${tenant.id}`);
          applied++;
        } catch (error) {
          failed++;
          await alerts.open({
            dedupeKey: `billing_sync:price_migration:${tenant.id}`,
            kind: 'billing_sync',
            severity: 'warning',
            message: `Novo preço aplicado no master, mas a assinatura no Asaas não foi atualizada: ${failure(error)}`,
            tenantId: tenant.id,
          });
        }
      }
      await db
        .update(priceMigrations)
        .set({ appliedCount: applied, failedCount: failed })
        .where(eq(priceMigrations.id, migration.id));
      migrated += applied;
    }
    return migrated;
  }
}
