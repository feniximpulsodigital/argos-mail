/**
 * Painel financeiro do master (seÃ§Ã£o 3.6): MRR, clientes por estado, cortesias, churn, previsÃ£o de
 * recebimento, inadimplÃªncia e margem estimada por cliente e por plano (preÃ§o âˆ’ envio âˆ’ infraestrutura
 * âˆ’ taxas âˆ’ impostos). Os custos vÃªm de `platform_settings.costs`, editÃ¡veis.
 */
import { monthlyEquivalentCents } from '@argos/shared/billing';
import { addDays, toCalendarDate, type Clock } from '@argos/shared/dates';
import { applyBasisPoints, mulDivRoundHalfUp } from '@argos/shared/money';
import { and, count, eq, gte, inArray, lte, sql, sum } from 'drizzle-orm';
import { PAID_STATUSES } from '../asaas/client.ts';
import { requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { payments, plans, subscriptions, tenantEvents, tenants, usageDaily, type CostSettings } from '../db/schema.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import type { SettingsService } from './settings.ts';

export interface MarginInput {
  revenueMonthlyCents: number;
  emailsLast30Days: number;
  /** CobranÃ§as por mÃªs (anual = 1/12): a taxa fixa do Asaas incide em cada uma. */
  paymentsPerMonth: number;
}

export interface MarginBreakdown {
  revenue_cents: number;
  send_cost_cents: number;
  infra_cost_cents: number;
  payment_fee_cents: number;
  tax_cents: number;
  margin_cents: number;
}

/** Custo de envio em centavos: emails Ã— (micro-US$ por mil) Ã— (centavos de R$ por US$). */
export function sendCostCents(emails: number, costs: CostSettings): number {
  return mulDivRoundHalfUp(emails * costs.send_cost_usd_micros_per_thousand, costs.usd_brl_cents, 1_000 * 1_000_000);
}

export function margin(input: MarginInput, costs: CostSettings): MarginBreakdown {
  const send = sendCostCents(input.emailsLast30Days, costs);
  const fee =
    applyBasisPoints(input.revenueMonthlyCents, costs.payment_fee_bp) +
    Math.round(costs.payment_fee_fixed_cents * input.paymentsPerMonth);
  const tax = applyBasisPoints(input.revenueMonthlyCents, costs.tax_bp);
  const infra = costs.infra_cost_cents_per_silo;
  return {
    revenue_cents: input.revenueMonthlyCents,
    send_cost_cents: send,
    infra_cost_cents: infra,
    payment_fee_cents: input.revenueMonthlyCents > 0 ? fee : 0,
    tax_cents: tax,
    margin_cents: input.revenueMonthlyCents - send - infra - (input.revenueMonthlyCents > 0 ? fee : 0) - tax,
  };
}

export interface FinanceDeps {
  db: Database;
  clock: Clock;
  settings: SettingsService;
  alerts: AlertsService;
}

export class FinanceService {
  readonly #deps: FinanceDeps;

  constructor(deps: FinanceDeps) {
    this.#deps = deps;
  }

  async summary(actor: Actor) {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'finance.read', { action: 'finance.summary' });
    const today = toCalendarDate(clock.now());
    const in30 = addDays(today, 30);
    const ago30 = addDays(today, -30);
    const thirtyDaysAgo = new Date(clock.now().getTime() - 30 * 86_400_000);

    const [statusRows, courtesyRows, subscriptionRows, forecast, overdue, received, canceled] = await Promise.all([
      db.select({ status: tenants.status, n: count() }).from(tenants).groupBy(tenants.status),
      db
        .select({ n: count() })
        .from(tenants)
        .where(and(eq(tenants.billingMode, 'courtesy'), inArray(tenants.status, ['provisioning', 'active']))),
      db
        .select({ valueCents: subscriptions.valueCents, cycle: subscriptions.cycle })
        .from(subscriptions)
        .innerJoin(tenants, eq(tenants.id, subscriptions.tenantId))
        .where(and(eq(subscriptions.status, 'active'), eq(tenants.status, 'active'))),
      db
        .select({ total: sum(payments.valueCents), n: count() })
        .from(payments)
        .where(
          and(
            eq(payments.status, 'PENDING'),
            eq(payments.deleted, false),
            gte(payments.dueDate, today),
            lte(payments.dueDate, in30),
          ),
        ),
      db
        .select({
          total: sum(payments.valueCents),
          n: count(),
          tenants: sql<number>`count(distinct ${payments.tenantId})`.mapWith(Number),
        })
        .from(payments)
        .where(and(eq(payments.status, 'OVERDUE'), eq(payments.deleted, false))),
      db
        .select({ total: sum(payments.valueCents) })
        .from(payments)
        .where(and(inArray(payments.status, [...PAID_STATUSES]), gte(payments.paidOn, ago30))),
      db
        .select({ n: sql<number>`count(distinct ${tenantEvents.tenantId})`.mapWith(Number) })
        .from(tenantEvents)
        .where(
          and(
            eq(tenantEvents.kind, 'status_change'),
            eq(tenantEvents.toStatus, 'canceled'),
            gte(tenantEvents.createdAt, thirtyDaysAgo),
          ),
        ),
    ]);

    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n]));
    const active = byStatus['active'] ?? 0;
    const canceledLast30 = canceled[0]?.n ?? 0;
    const mrr = subscriptionRows.reduce((total, s) => total + monthlyEquivalentCents(s.valueCents, s.cycle), 0);
    return {
      mrr_cents: mrr,
      arr_cents: mrr * 12,
      tenants_by_status: byStatus,
      paying_tenants: subscriptionRows.length,
      courtesy_tenants: courtesyRows[0]?.n ?? 0,
      churn_30d: {
        canceled: canceledLast30,
        /** Cancelados nos Ãºltimos 30 dias Ã· (ativos + cancelados), em pontos-base. */
        rate_bp: active + canceledLast30 > 0 ? Math.round((canceledLast30 * 10_000) / (active + canceledLast30)) : 0,
      },
      forecast_30d_cents: Number(forecast[0]?.total ?? 0),
      forecast_30d_payments: forecast[0]?.n ?? 0,
      overdue_cents: Number(overdue[0]?.total ?? 0),
      overdue_payments: overdue[0]?.n ?? 0,
      overdue_tenants: overdue[0]?.tenants ?? 0,
      received_30d_cents: Number(received[0]?.total ?? 0),
    };
  }

  /** Margem estimada por cliente ativo (Ãºltimos 30 dias de envio) e o agregado por plano. */
  async margins(actor: Actor | null) {
    const { db, clock } = this.#deps;
    if (actor) await requirePermission(db, actor, 'finance.read', { action: 'finance.margins' });
    const costs = await this.#deps.settings.costs();
    const ago30 = addDays(toCalendarDate(clock.now()), -30);
    const rows = await db
      .select({
        tenant: {
          id: tenants.id,
          slug: tenants.slug,
          displayName: tenants.displayName,
          billingMode: tenants.billingMode,
        },
        plan: { id: plans.id, name: plans.name },
        subscriptionValue: subscriptions.valueCents,
        subscriptionCycle: subscriptions.cycle,
      })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .leftJoin(subscriptions, and(eq(subscriptions.tenantId, tenants.id), eq(subscriptions.status, 'active')))
      .where(eq(tenants.status, 'active'));
    const usage = await db
      .select({ tenantId: usageDaily.tenantId, emails: sum(usageDaily.emailsSent) })
      .from(usageDaily)
      .where(gte(usageDaily.date, ago30))
      .groupBy(usageDaily.tenantId);
    const emailsBy = new Map(usage.map((u) => [u.tenantId, Number(u.emails ?? 0)]));

    const perTenant = rows.map((row) => {
      const cycle = row.subscriptionCycle ?? 'monthly';
      const revenue = row.subscriptionValue === null ? 0 : monthlyEquivalentCents(row.subscriptionValue, cycle);
      const breakdown = margin(
        {
          revenueMonthlyCents: revenue,
          emailsLast30Days: emailsBy.get(row.tenant.id) ?? 0,
          paymentsPerMonth: cycle === 'yearly' ? 1 / 12 : 1,
        },
        costs,
      );
      return {
        tenant_id: row.tenant.id,
        slug: row.tenant.slug,
        display_name: row.tenant.displayName,
        billing_mode: row.tenant.billingMode,
        plan_id: row.plan.id,
        plan_name: row.plan.name,
        emails_30d: emailsBy.get(row.tenant.id) ?? 0,
        ...breakdown,
      };
    });
    const perPlan = new Map<string, { plan_id: string; plan_name: string; tenants: number } & MarginBreakdown>();
    for (const t of perTenant) {
      const entry = perPlan.get(t.plan_id) ?? {
        plan_id: t.plan_id,
        plan_name: t.plan_name,
        tenants: 0,
        revenue_cents: 0,
        send_cost_cents: 0,
        infra_cost_cents: 0,
        payment_fee_cents: 0,
        tax_cents: 0,
        margin_cents: 0,
      };
      entry.tenants++;
      entry.revenue_cents += t.revenue_cents;
      entry.send_cost_cents += t.send_cost_cents;
      entry.infra_cost_cents += t.infra_cost_cents;
      entry.payment_fee_cents += t.payment_fee_cents;
      entry.tax_cents += t.tax_cents;
      entry.margin_cents += t.margin_cents;
      perPlan.set(t.plan_id, entry);
    }
    return { costs, tenants: perTenant, plans: [...perPlan.values()] };
  }

  /** Alerta de margem negativa por cliente (cortesias ficam de fora: margem negativa Ã© esperada). */
  async checkMargins(): Promise<number> {
    const { tenants: rows } = await this.margins(null);
    let negative = 0;
    for (const row of rows) {
      const key = `margin_negative:${row.tenant_id}`;
      if (row.billing_mode !== 'courtesy' && row.margin_cents < 0) {
        negative++;
        await this.#deps.alerts.open({
          dedupeKey: key,
          kind: 'margin_negative',
          severity: 'warning',
          message: `Margem estimada negativa em ${row.slug}: ${(row.margin_cents / 100).toFixed(2)} BRL/mÃªs.`,
          tenantId: row.tenant_id,
        });
      } else {
        await this.#deps.alerts.resolveKey(key);
      }
    }
    return negative;
  }
}
