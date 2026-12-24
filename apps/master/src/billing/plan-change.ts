/**
 * Troca de plano com pró-rata (seção 3.6.1). A simulação e a aplicação usam o mesmo cálculo; o dono
 * troca pelo master e, na Fase 4, o cliente troca pelo console (mesmo service, pela API interna).
 *
 * - Só há pró-rata quando o ciclo em curso já foi pago; antes disso (teste grátis, primeira cobrança
 *   em aberto) basta mudar o valor da assinatura e das cobranças pendentes.
 * - Upgrade: limites novos na hora e cobrança avulsa do proporcional (abaixo do mínimo, vai para a
 *   próxima fatura). Downgrade: o uso atual precisa caber no plano novo; o crédito abate a próxima
 *   fatura.
 */
import { cycleEnd, effectivePriceCents, prorate, type BillingCycle } from '@argos/shared/billing';
import {
  addDays,
  daysBetween,
  parseCalendarDate,
  toCalendarDate,
  type CalendarDate,
  type Clock,
} from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { PAID_STATUSES } from '../asaas/client.ts';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { payments, planPriceVersions, plans, tenantEvents, tenants, usageDaily } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import { currentPriceVersion } from '../plans/service.ts';
import type { SiloControl } from '../silos/control.ts';
import { upgradeChargeEmail } from './emails.ts';
import { termsOf, type BillingService, type TenantRow } from './service.ts';
import type { SettingsService } from './settings.ts';

export interface PlanChangeDeps {
  db: Database;
  clock: Clock;
  billing: BillingService;
  settings: SettingsService;
  silos: SiloControl;
  mailer: Mailer;
}

export interface PlanChangeInput {
  planId: string;
  cycle: BillingCycle;
}

export interface UsageBlocker {
  resource: 'contacts' | 'workspaces' | 'members';
  current: number;
  limit: number;
}

export interface PlanChangeSimulation {
  tenantId: string;
  fromPlan: { id: string; name: string; cycle: BillingCycle; valueCents: number };
  toPlan: { id: string; name: string; cycle: BillingCycle; valueCents: number; priceVersionId: string };
  /** `charge_now`: cobrança avulsa; `next_invoice`: ajuste na próxima fatura; `none`: nada a cobrar. */
  outcome: 'charge_now' | 'next_invoice_debit' | 'next_invoice_credit' | 'none';
  amountCents: number;
  remainingDays: number | null;
  cycleDays: number | null;
  /** Desde quando a assinatura cobra o valor novo. */
  newValueFrom: string | null;
  chargeDueDate: string | null;
  /** O que precisa ser reduzido antes de um downgrade. Não vazio = troca bloqueada. */
  blockers: UsageBlocker[];
}

export class PlanChangeService {
  readonly #deps: PlanChangeDeps;

  constructor(deps: PlanChangeDeps) {
    this.#deps = deps;
  }

  #today(): CalendarDate {
    return toCalendarDate(this.#deps.clock.now());
  }

  /** Ciclo em curso já pago (vencimento da cobrança paga ≤ hoje < fim do ciclo). */
  async #paidCycleStart(tenant: TenantRow): Promise<CalendarDate | null> {
    const today = this.#today();
    const rows = await this.#deps.db
      .select({ dueDate: payments.dueDate, status: payments.status })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenant.id),
          eq(payments.kind, 'subscription'),
          inArray(payments.status, [...PAID_STATUSES]),
        ),
      )
      .orderBy(desc(payments.dueDate))
      .limit(5);
    for (const row of rows) {
      const start = parseCalendarDate(row.dueDate);
      if (daysBetween(start, today) >= 0 && daysBetween(today, cycleEnd(start, tenant.billingCycle)) > 0) return start;
    }
    return null;
  }

  /** Uso mais recente informado pelo engine contra os limites do plano novo. */
  async #blockers(tenantId: string, plan: typeof plans.$inferSelect): Promise<UsageBlocker[]> {
    const [usage] = await this.#deps.db
      .select()
      .from(usageDaily)
      .where(eq(usageDaily.tenantId, tenantId))
      .orderBy(desc(usageDaily.date))
      .limit(1);
    if (!usage) return [];
    const blockers: UsageBlocker[] = [];
    const check = (resource: UsageBlocker['resource'], current: number, limit: number | null) => {
      if (limit !== null && current > limit) blockers.push({ resource, current, limit });
    };
    // Com excedente ligado, contatos acima do limite são cobrados, não bloqueados.
    if (!plan.overage.enabled) check('contacts', usage.contactsTotal, plan.limits.contacts);
    check('workspaces', usage.workspaces, plan.limits.workspaces);
    check('members', usage.members, plan.limits.members);
    return blockers;
  }

  async simulate(tenantId: string, input: PlanChangeInput): Promise<PlanChangeSimulation> {
    const { db, billing } = this.#deps;
    const tenant = await billing.tenant(tenantId);
    if (tenant.status !== 'active' && tenant.status !== 'provisioning') {
      throw problems.conflict('Só clientes ativos trocam de plano.');
    }
    const [currentPlan] = await db.select().from(plans).where(eq(plans.id, tenant.planId));
    if (!currentPlan) throw problems.conflict('Plano atual não encontrado.');
    const { plan: newPlan, price } = await currentPriceVersion(db, input.planId);
    const samePrice = newPlan.id === tenant.planId && input.cycle === tenant.billingCycle;
    if (samePrice) throw problems.unprocessable('O cliente já está neste plano e ciclo.');

    const courtesy = tenant.billingMode === 'courtesy';
    const currentValue = courtesy ? 0 : await billing.cycleValueCents(tenant);
    const newList = input.cycle === 'yearly' ? price.yearlyCents : price.monthlyCents;
    const newValue = courtesy ? 0 : effectivePriceCents(newList, termsOf(tenant), tenant.discountCyclesUsed);
    const blockers = await this.#blockers(tenant.id, newPlan);

    const base = {
      tenantId: tenant.id,
      fromPlan: { id: currentPlan.id, name: currentPlan.name, cycle: tenant.billingCycle, valueCents: currentValue },
      toPlan: {
        id: newPlan.id,
        name: newPlan.name,
        cycle: input.cycle,
        valueCents: newValue,
        priceVersionId: price.id,
      },
      blockers,
    };
    const cycleStart = courtesy ? null : await this.#paidCycleStart(tenant);
    if (!cycleStart) {
      return {
        ...base,
        outcome: 'none',
        amountCents: 0,
        remainingDays: null,
        cycleDays: null,
        newValueFrom: null,
        chargeDueDate: null,
      };
    }
    const result = prorate({
      cycleStart,
      currentCycle: tenant.billingCycle,
      currentPriceCents: currentValue,
      newPriceCents: newValue,
      newCycle: input.cycle,
      changeDate: this.#today(),
    });
    const settings = await this.#deps.settings.billing();
    const outcome =
      result.kind === 'none'
        ? 'none'
        : result.kind === 'credit'
          ? 'next_invoice_credit'
          : result.amountCents >= settings.min_charge_cents
            ? 'charge_now'
            : 'next_invoice_debit';
    return {
      ...base,
      outcome,
      amountCents: result.amountCents,
      remainingDays: result.remainingDays,
      cycleDays: result.cycleDays,
      newValueFrom: result.cycleEnd,
      chargeDueDate: outcome === 'charge_now' ? addDays(this.#today(), settings.upgrade_due_days) : null,
    };
  }

  async apply(actor: Actor, tenantId: string, input: PlanChangeInput, reason: string): Promise<PlanChangeSimulation> {
    const { db, clock, billing } = this.#deps;
    await requirePermission(db, actor, 'billing.write', {
      action: 'billing.change_plan',
      targetType: 'tenant',
      targetId: tenantId,
      details: { plan_id: input.planId, cycle: input.cycle },
    });
    const simulation = await this.simulate(tenantId, input);
    if (simulation.blockers.length > 0) {
      throw problems.unprocessable(
        'O uso atual não cabe no plano novo. Reduza antes de trocar.',
        simulation.blockers.map((b) => ({ path: b.resource, message: `${b.current} em uso, limite ${b.limit}` })),
      );
    }

    await db.transaction(async (tx) => {
      const [version] = await tx
        .select({ id: planPriceVersions.id })
        .from(planPriceVersions)
        .where(eq(planPriceVersions.id, simulation.toPlan.priceVersionId));
      if (!version) throw problems.conflict('Versão de preço não encontrada.');
      await tx
        .update(tenants)
        .set({
          planId: simulation.toPlan.id,
          priceVersionId: simulation.toPlan.priceVersionId,
          billingCycle: input.cycle,
          updatedAt: clock.now(),
        })
        .where(eq(tenants.id, tenantId));
      await tx.insert(tenantEvents).values({
        id: uuidv7(),
        tenantId,
        kind: 'plan_change',
        actorUserId: actorUserId(actor),
        actorLabel: actor.label,
        reason,
        data: {
          from: simulation.fromPlan,
          to: simulation.toPlan,
          outcome: simulation.outcome,
          amount_cents: simulation.amountCents,
        },
      });
      await recordAudit(tx, actor, {
        action: 'billing.change_plan',
        targetType: 'tenant',
        targetId: tenantId,
        details: { from: simulation.fromPlan.id, to: simulation.toPlan.id, outcome: simulation.outcome, reason },
      });
    });

    // Limites novos valem na hora, tanto no upgrade quanto no downgrade.
    await this.#deps.silos.pushLimits(tenantId);
    await billing.syncSubscriptionValue(actor, tenantId, `troca para o plano ${simulation.toPlan.name}`);

    const label = `Pró-rata da troca para o plano ${simulation.toPlan.name}`;
    switch (simulation.outcome) {
      case 'charge_now': {
        const payment = await billing.createCharge(actor, tenantId, {
          kind: 'proration',
          valueCents: simulation.amountCents,
          dueDate: simulation.chargeDueDate ?? addDays(this.#today(), 3),
          description: label,
        });
        const tenant = await billing.tenant(tenantId);
        if (payment.invoiceUrl) {
          await this.#deps.mailer.send(
            upgradeChargeEmail({
              to: tenant.billingEmail,
              name: tenant.contactName,
              company: tenant.displayName,
              amountCents: payment.valueCents,
              dueDate: payment.dueDate,
              paymentUrl: payment.invoiceUrl,
              planName: simulation.toPlan.name,
            }),
          );
        }
        break;
      }
      case 'next_invoice_debit':
        await billing.addAdjustment(actor, tenantId, -simulation.amountCents, label);
        break;
      case 'next_invoice_credit':
        await billing.addAdjustment(
          actor,
          tenantId,
          simulation.amountCents,
          `Crédito da troca para o plano ${simulation.toPlan.name}`,
        );
        break;
      case 'none':
        break;
    }
    return simulation;
  }
}
