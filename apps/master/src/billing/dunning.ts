/**
 * Jobs de cobrança (seção 4.4, 3.10 e 4.5):
 * - diário: lembretes D-3/D0, lembrete semanal de quem está suspenso, parada do engine depois de N
 *   dias suspenso, fim do prazo extra, fim de cortesia, migração de preço agendada ("migrar assinantes");
 * - de hora em hora: carrinho abandonado (1 h, 24 h, limpeza em 7 dias), sincronização da suspensão
 *   nos engines e eventos do Asaas que ficaram pendentes;
 * - reconciliação diária com a API do Asaas (corrige webhook perdido; alerta fila interrompida);
 * - fechamento mensal do excedente.
 * Tudo é idempotente: rodar duas vezes no mesmo dia não manda email duas vezes.
 */
import { addMonthsClamped } from '@argos/shared/billing';
import { mulDivRoundHalfUp } from '@argos/shared/money';
import { addDays, parseCalendarDate, toCalendarDate, type CalendarDate, type Clock } from '@argos/shared/dates';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, max, sql, sum } from 'drizzle-orm';
import { PAID_STATUSES, type AsaasPayment } from '../asaas/client.ts';
import type { Database } from '../db/client.ts';
import { asaasEvents, overageCharges, payments, plans, silos, tenants, usageDaily } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import { shouldBeSuspended } from '../silos/control.ts';
import type { TenantsService } from '../tenants/service.ts';
import { cartReminderEmail, courtesyEndedEmail, dueReminderEmail, overageChargeEmail } from './emails.ts';
import type { BillingEvents } from './events.ts';
import { billingActor, type BillingLifecycle } from './lifecycle.ts';
import type { PriceMigrationService } from './price-migration.ts';
import type { BillingService } from './service.ts';
import type { SettingsService } from './settings.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Carrinho abandonado é limpo depois disto (seção 3.10). */
export const CART_TTL_DAYS = 7;

export interface DunningDeps {
  db: Database;
  clock: Clock;
  billing: BillingService;
  lifecycle: BillingLifecycle;
  events: BillingEvents;
  settings: SettingsService;
  tenants: TenantsService;
  alerts: AlertsService;
  mailer: Mailer;
  priceMigrations: PriceMigrationService;
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Evento que a reconciliação sintetiza para levar o espelho ao status atual da API. */
export function eventForStatus(status: string, known: boolean): string {
  if (status === 'CONFIRMED') return 'PAYMENT_CONFIRMED';
  if (PAID_STATUSES.has(status)) return 'PAYMENT_RECEIVED';
  if (status === 'OVERDUE') return 'PAYMENT_OVERDUE';
  if (status === 'REFUNDED') return 'PAYMENT_REFUNDED';
  if (status === 'CHARGEBACK_REQUESTED') return 'PAYMENT_CHARGEBACK_REQUESTED';
  return known ? 'PAYMENT_UPDATED' : 'PAYMENT_CREATED';
}

export interface OverageResult {
  emailsSent: number;
  emailsOver: number;
  contactsPeak: number;
  contactsOver: number;
  amountCents: number;
}

/** Excedente do mês: proporcional ao que passou do limite (valor por mil, arredondado no total). */
export function computeOverage(
  usage: { emailsSent: number; contactsPeak: number },
  limits: { emails_per_month: number | null; contacts: number | null },
  prices: { per_thousand_emails_cents: number; per_thousand_contacts_cents: number },
): OverageResult {
  const emailsOver = limits.emails_per_month === null ? 0 : Math.max(0, usage.emailsSent - limits.emails_per_month);
  const contactsOver = limits.contacts === null ? 0 : Math.max(0, usage.contactsPeak - limits.contacts);
  const amountCents =
    mulDivRoundHalfUp(emailsOver, prices.per_thousand_emails_cents, 1000) +
    mulDivRoundHalfUp(contactsOver, prices.per_thousand_contacts_cents, 1000);
  return { emailsSent: usage.emailsSent, emailsOver, contactsPeak: usage.contactsPeak, contactsOver, amountCents };
}

export class Dunning {
  readonly #deps: DunningDeps;

  constructor(deps: DunningDeps) {
    this.#deps = deps;
  }

  #today(): CalendarDate {
    return toCalendarDate(this.#deps.clock.now());
  }

  async #each<T extends { id: string; slug: string }>(rows: T[], what: string, action: (row: T) => Promise<void>) {
    for (const row of rows) {
      try {
        await action(row);
      } catch (error) {
        await this.#deps.alerts.open({
          dedupeKey: `dunning:${what}:${row.id}`,
          kind: 'billing_job',
          severity: 'warning',
          message: `Cobrança de ${row.slug}: falha em "${what}": ${failure(error)}`,
          tenantId: row.id,
        });
      }
    }
  }

  // ------------------------------------------------------------------------------------------
  // Diário

  async daily(): Promise<void> {
    await this.sendDueReminders();
    await this.sendWeeklySuspendedReminders();
    await this.stopLongSuspendedEngines();
    await this.expireGrace();
    await this.endCourtesies();
    await this.#deps.priceMigrations.applyDue();
  }

  /** D-3 e D0, com o link de pagamento; cada lembrete sai uma vez por cobrança. */
  async sendDueReminders(): Promise<number> {
    const { db, mailer } = this.#deps;
    const today = this.#today();
    const targets: { when: 'd-3' | 'd0'; date: CalendarDate }[] = [
      { when: 'd-3', date: addDays(today, 3) },
      { when: 'd0', date: today },
    ];
    let sent = 0;
    for (const target of targets) {
      const rows = await db
        .select({ payment: payments, tenant: tenants })
        .from(payments)
        .innerJoin(tenants, eq(tenants.id, payments.tenantId))
        .where(
          and(
            eq(payments.status, 'PENDING'),
            eq(payments.deleted, false),
            eq(payments.dueDate, target.date),
            isNotNull(payments.invoiceUrl),
            sql`not (${payments.remindersSent} @> ${JSON.stringify([target.when])}::jsonb)`,
            inArray(tenants.status, ['active', 'provisioning', 'suspended', 'pending_payment']),
            sql`${tenants.billingMode} <> 'courtesy'`,
          ),
        );
      for (const { payment, tenant } of rows) {
        // Carrinho abandonado tem régua própria.
        if (tenant.status === 'pending_payment' && tenant.origin === 'checkout') continue;
        await mailer.send(
          dueReminderEmail(
            {
              to: tenant.billingEmail,
              name: tenant.contactName,
              company: tenant.displayName,
              amountCents: payment.valueCents,
              dueDate: payment.dueDate,
              paymentUrl: payment.invoiceUrl ?? '',
            },
            target.when,
          ),
        );
        await db
          .update(payments)
          .set({ remindersSent: [...payment.remindersSent, target.when] })
          .where(eq(payments.id, payment.id));
        sent++;
      }
    }
    return sent;
  }

  async sendWeeklySuspendedReminders(): Promise<number> {
    const { db, clock } = this.#deps;
    const weekAgo = new Date(clock.now().getTime() - 7 * DAY_MS);
    const rows = await db
      .select()
      .from(tenants)
      .where(
        and(
          eq(tenants.status, 'suspended'),
          eq(tenants.suspensionCause, 'billing'),
          lte(tenants.suspendedAt, weekAgo),
          sql`(${tenants.lastDunningReminderAt} is null or ${tenants.lastDunningReminderAt} <= ${weekAgo})`,
        ),
      );
    await this.#each(rows, 'lembrete semanal', async (tenant) => {
      await this.#deps.lifecycle.sendSuspendedEmail(tenant, true);
      await db.update(tenants).set({ lastDunningReminderAt: clock.now() }).where(eq(tenants.id, tenant.id));
    });
    return rows.length;
  }

  /** Economia (seção 4.4): engine parado depois de N dias suspenso por atraso; banco e backups ficam. */
  async stopLongSuspendedEngines(): Promise<number> {
    const { db, clock } = this.#deps;
    const settings = await this.#deps.settings.billing();
    if (settings.stop_engine_after_days <= 0) return 0;
    const limit = new Date(clock.now().getTime() - settings.stop_engine_after_days * DAY_MS);
    const rows = await db
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .innerJoin(silos, eq(silos.tenantId, tenants.id))
      .where(
        and(
          eq(tenants.status, 'suspended'),
          eq(tenants.suspensionCause, 'billing'),
          lte(tenants.suspendedAt, limit),
          isNull(silos.engineStoppedAt),
        ),
      );
    await this.#each(rows, 'parar o engine', async (tenant) => {
      await this.#deps.lifecycle.silos.stopEngine(tenant.id);
    });
    return rows.length;
  }

  /** Prazo extra vencido com fatura em atraso: suspende. */
  async expireGrace(): Promise<number> {
    const { db, clock } = this.#deps;
    const today = this.#today();
    const rows = await db
      .select()
      .from(tenants)
      .where(and(isNotNull(tenants.graceUntil), lt(tenants.graceUntil, today)));
    await this.#each(rows, 'fim do prazo extra', async (tenant) => {
      await db.update(tenants).set({ graceUntil: null, updatedAt: clock.now() }).where(eq(tenants.id, tenant.id));
      if (tenant.status === 'active' && (await this.#deps.billing.hasOverduePayments(tenant.id))) {
        await this.#deps.tenants.transition(
          billingActor,
          tenant.id,
          'suspended',
          'Fim do prazo extra com fatura em atraso',
          {
            cause: 'billing',
          },
        );
      }
    });
    return rows.length;
  }

  /** Cortesia com data de fim: passa ao modo padrão (gera assinatura) ou suspende (seção 3.2). */
  async endCourtesies(): Promise<number> {
    const { db, clock, mailer } = this.#deps;
    const rows = await db
      .select()
      .from(tenants)
      .where(
        and(
          eq(tenants.billingMode, 'courtesy'),
          inArray(tenants.status, ['active', 'provisioning']),
          isNotNull(tenants.courtesyEndsAt),
          lte(tenants.courtesyEndsAt, clock.now()),
        ),
      );
    const settings = await this.#deps.settings.billing();
    await this.#each(rows, 'fim da cortesia', async (tenant) => {
      const action = tenant.courtesyEndAction ?? settings.courtesy_default_end_action;
      if (action === 'convert') {
        const updated = await this.#deps.tenants.changeBilling(
          billingActor,
          tenant.id,
          { mode: 'standard' },
          'Fim do período de cortesia',
        );
        const subscription = await this.#deps.billing.activeSubscription(tenant.id);
        const firstPayment = subscription ? await this.#firstOpenPayment(tenant.id) : null;
        await mailer.send(
          courtesyEndedEmail({
            to: updated.billingEmail,
            name: updated.contactName,
            company: updated.displayName,
            action,
            paymentUrl: firstPayment?.invoiceUrl ?? undefined,
            amountCents: firstPayment?.valueCents,
            dueDate: firstPayment?.dueDate,
          }),
        );
      } else {
        await db.update(tenants).set({ courtesyEndsAt: null }).where(eq(tenants.id, tenant.id));
        if (tenant.status === 'active') {
          await this.#deps.tenants.transition(billingActor, tenant.id, 'suspended', 'Fim do período de cortesia', {
            cause: 'courtesy',
          });
        }
        await mailer.send(
          courtesyEndedEmail({
            to: tenant.billingEmail,
            name: tenant.contactName,
            company: tenant.displayName,
            action,
          }),
        );
      }
    });
    return rows.length;
  }

  async #firstOpenPayment(tenantId: string) {
    const [row] = await this.#deps.db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenantId),
          inArray(payments.status, ['PENDING', 'OVERDUE']),
          eq(payments.deleted, false),
        ),
      )
      .orderBy(asc(payments.dueDate))
      .limit(1);
    return row ?? null;
  }

  // ------------------------------------------------------------------------------------------
  // De hora em hora

  async hourly(): Promise<void> {
    await this.#deps.events.processPending();
    await this.sendCartReminders();
    await this.cleanupAbandonedCarts();
    await this.syncEngines();
  }

  async sendCartReminders(): Promise<number> {
    const { db, clock, mailer } = this.#deps;
    const now = clock.now().getTime();
    const rows = await db
      .select()
      .from(tenants)
      .where(
        and(
          eq(tenants.status, 'pending_payment'),
          eq(tenants.origin, 'checkout'),
          lt(tenants.cartRemindersSent, 2),
          lte(tenants.createdAt, new Date(now - HOUR_MS)),
        ),
      );
    let sent = 0;
    await this.#each(rows, 'lembrete de carrinho', async (tenant) => {
      const age = now - tenant.createdAt.getTime();
      const attempt: 1 | 2 | null = tenant.cartRemindersSent === 0 ? 1 : age >= DAY_MS ? 2 : null;
      if (!attempt) return;
      const payment = await this.#firstOpenPayment(tenant.id);
      if (!payment?.invoiceUrl) return;
      await mailer.send(
        cartReminderEmail(
          {
            to: tenant.billingEmail,
            name: tenant.contactName,
            company: tenant.displayName,
            amountCents: payment.valueCents,
            dueDate: payment.dueDate,
            paymentUrl: payment.invoiceUrl,
          },
          attempt,
        ),
      );
      // Quem já passou de 24 h sem o primeiro lembrete recebe só um.
      await db
        .update(tenants)
        .set({ cartRemindersSent: attempt === 1 && age >= DAY_MS ? 2 : attempt })
        .where(eq(tenants.id, tenant.id));
      sent++;
    });
    return sent;
  }

  /** Carrinho de mais de 7 dias: cancela, exclui a assinatura e libera o subdomínio. */
  async cleanupAbandonedCarts(): Promise<number> {
    const { db, clock } = this.#deps;
    const rows = await db
      .select()
      .from(tenants)
      .where(
        and(
          eq(tenants.status, 'pending_payment'),
          eq(tenants.origin, 'checkout'),
          lte(tenants.createdAt, new Date(clock.now().getTime() - CART_TTL_DAYS * DAY_MS)),
        ),
      );
    await this.#each(rows, 'limpar carrinho', async (tenant) => {
      await this.#deps.tenants.transition(billingActor, tenant.id, 'canceled', 'Carrinho abandonado por 7 dias');
      await this.#deps.tenants.releaseSlug(billingActor, tenant.id, 'carrinho abandonado');
    });
    return rows.length;
  }

  /** Engine no estado errado (chamada que falhou antes): repete até o engine confirmar. */
  async syncEngines(): Promise<number> {
    const rows = await this.#deps.db
      .select({ tenant: tenants, silo: silos })
      .from(tenants)
      .innerJoin(silos, eq(silos.tenantId, tenants.id))
      .where(inArray(tenants.status, ['active', 'suspended', 'canceled']));
    let fixed = 0;
    for (const { tenant, silo } of rows) {
      const desired = shouldBeSuspended(tenant.status);
      if (silo.engineSuspended === desired && (desired || !silo.engineStoppedAt)) continue;
      await this.#deps.lifecycle.syncEngine(tenant);
      fixed++;
    }
    return fixed;
  }

  // ------------------------------------------------------------------------------------------
  // Reconciliação diária

  /**
   * Compara as cobranças da API com o espelho e sintetiza o evento que faltou (webhook perdido). Os
   * eventos sintetizados passam pelo mesmo processamento do webhook.
   */
  async reconcile(): Promise<{ checked: number; synthesized: number }> {
    const { db, settings } = this.#deps;
    if (!(await settings.asaasConfigured())) return { checked: 0, synthesized: 0 };
    const client = await settings.asaas();
    await this.#checkWebhook();

    const rows = await db
      .select()
      .from(tenants)
      .where(
        and(
          isNotNull(tenants.asaasCustomerId),
          inArray(tenants.status, ['pending_payment', 'provisioning', 'active', 'suspended', 'canceled']),
        ),
      );
    const since = addDays(this.#today(), -120);
    let synthesized = 0;
    await this.#each(rows, 'reconciliação', async (tenant) => {
      const remote = await client.listPayments({ customer: tenant.asaasCustomerId ?? '', dueDateFrom: since });
      const mirror = await db
        .select()
        .from(payments)
        .where(and(eq(payments.tenantId, tenant.id), gte(payments.dueDate, since)));
      const known = new Map(mirror.map((p) => [p.asaasPaymentId, p]));
      for (const payment of remote) {
        const local = known.get(payment.id);
        known.delete(payment.id);
        if (local?.status === payment.status && local.valueCents === Math.round(payment.value * 100)) continue;
        synthesized += await this.#synthesize(eventForStatus(payment.status, local !== undefined), payment);
      }
      // No espelho e fora da API: provavelmente excluída.
      for (const local of known.values()) {
        if (local.deleted || PAID_STATUSES.has(local.status)) continue;
        const payment = await client.getPayment(local.asaasPaymentId).catch(() => null);
        if (!payment) continue;
        if (payment.deleted) synthesized += await this.#synthesize('PAYMENT_DELETED', payment);
        else if (payment.status !== local.status)
          synthesized += await this.#synthesize(eventForStatus(payment.status, true), payment);
      }
    });
    return { checked: rows.length, synthesized };
  }

  async #synthesize(event: string, payment: AsaasPayment): Promise<number> {
    const id = `recon:${payment.id}:${event}:${payment.status}:${payment.deleted === true ? 'd' : 'a'}`;
    const { duplicate } = await this.#deps.events.record({ id, event, payment }, 'reconciliation');
    if (!duplicate) {
      const [row] = await this.#deps.db
        .select({ lastError: asaasEvents.lastError })
        .from(asaasEvents)
        .where(eq(asaasEvents.id, id));
      if (row?.lastError) throw new Error(row.lastError);
    }
    return duplicate ? 0 : 1;
  }

  /** Fila do webhook interrompida pelo Asaas (15 falhas seguidas) vira alerta crítico. */
  async #checkWebhook(): Promise<void> {
    const { alerts, settings } = this.#deps;
    const view = await settings.view();
    const client = await settings.asaas();
    const key = 'asaas_webhook';
    if (!view.asaas.webhook_id) {
      await alerts.open({
        dedupeKey: key,
        kind: 'asaas_webhook',
        severity: 'critical',
        message: 'O webhook do Asaas não está conectado (Configurações → Asaas → Conectar webhook).',
      });
      return;
    }
    const webhook = (await client.listWebhooks()).find((w) => w.id === view.asaas.webhook_id);
    if (!webhook) {
      await alerts.open({
        dedupeKey: key,
        kind: 'asaas_webhook',
        severity: 'critical',
        message: 'O webhook do Asaas foi removido da conta.',
      });
    } else if (webhook.interrupted || webhook.enabled === false) {
      await alerts.open({
        dedupeKey: key,
        kind: 'asaas_webhook',
        severity: 'critical',
        message: 'A fila do webhook do Asaas está interrompida. Corrija a causa e reative em Configurações → Asaas.',
      });
    } else {
      await alerts.resolveKey(key);
    }
  }

  // ------------------------------------------------------------------------------------------
  // Excedente (mensal)

  /** Fecha o excedente de um mês (`AAAA-MM`); por padrão, o mês anterior ao de hoje. */
  async closeOverage(month?: string): Promise<number> {
    const { db } = this.#deps;
    const today = this.#today();
    const target = month ?? previousMonth(today);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) throw new RangeError('mês no formato AAAA-MM');
    const first = parseCalendarDate(`${target}-01`);
    const nextFirst = addMonthsClamped(first, 1);
    const rows = await db
      .select({ tenant: tenants, plan: plans })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .where(and(inArray(tenants.status, ['active', 'suspended']), sql`${tenants.billingMode} <> 'courtesy'`));
    const settings = await this.#deps.settings.billing();
    let charged = 0;
    for (const { tenant, plan } of rows) {
      if (!plan.overage.enabled) continue;
      try {
        const [usage] = await db
          .select({ emails: sum(usageDaily.emailsSent), contacts: max(usageDaily.contactsTotal) })
          .from(usageDaily)
          .where(and(eq(usageDaily.tenantId, tenant.id), gte(usageDaily.date, first), lt(usageDaily.date, nextFirst)));
        const result = computeOverage(
          { emailsSent: Number(usage?.emails ?? 0), contactsPeak: usage?.contacts ?? 0 },
          plan.limits,
          plan.overage,
        );
        const [inserted] = await db
          .insert(overageCharges)
          .values({ tenantId: tenant.id, month: target, ...result })
          .onConflictDoNothing()
          .returning();
        if (!inserted || result.amountCents === 0) continue;
        const detail = [
          result.emailsOver > 0 ? `${result.emailsOver.toLocaleString('pt-BR')} emails acima do limite` : null,
          result.contactsOver > 0 ? `${result.contactsOver.toLocaleString('pt-BR')} contatos acima do limite` : null,
        ]
          .filter(Boolean)
          .join(' e ');
        const description = `Excedente de ${target}: ${detail}`;
        if (result.amountCents < settings.min_charge_cents) {
          await this.#deps.billing.addAdjustment(billingActor, tenant.id, -result.amountCents, description);
          continue;
        }
        const payment = await this.#deps.billing.createCharge(billingActor, tenant.id, {
          kind: 'overage',
          valueCents: result.amountCents,
          dueDate: addDays(today, settings.upgrade_due_days),
          description,
        });
        await db
          .update(overageCharges)
          .set({ asaasPaymentId: payment.asaasPaymentId })
          .where(and(eq(overageCharges.tenantId, tenant.id), eq(overageCharges.month, target)));
        if (payment.invoiceUrl) {
          await this.#deps.mailer.send(
            overageChargeEmail({
              to: tenant.billingEmail,
              name: tenant.contactName,
              company: tenant.displayName,
              amountCents: payment.valueCents,
              dueDate: payment.dueDate,
              paymentUrl: payment.invoiceUrl,
              month: target,
              detail,
            }),
          );
        }
        charged++;
      } catch (error) {
        await this.#deps.alerts.open({
          dedupeKey: `overage:${target}:${tenant.id}`,
          kind: 'billing_job',
          severity: 'warning',
          message: `Excedente de ${target} de ${tenant.slug}: ${failure(error)}`,
          tenantId: tenant.id,
        });
      }
    }
    return charged;
  }
}

/** `AAAA-MM` do mês anterior ao de `date`. */
export function previousMonth(date: CalendarDate): string {
  const [y = 0, m = 1] = date.split('-').map(Number);
  const total = y * 12 + (m - 1) - 1;
  const year = Math.floor(total / 12);
  const monthIndex = total - year * 12 + 1;
  return `${String(year).padStart(4, '0')}-${String(monthIndex).padStart(2, '0')}`;
}
