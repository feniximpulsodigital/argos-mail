/**
 * Webhook do Asaas (seção 4.3): o evento é gravado pelo `id` (entrega "pelo menos uma vez" vira
 * efeito único), a resposta 200 sai na hora e o processamento roda na fila. Cada handler é
 * idempotente: reprocessar o mesmo evento, ou um evento sintetizado pela reconciliação, não repete
 * transições nem emails.
 */
import { timingSafeEqual } from 'node:crypto';
import { discountStillActive } from '@argos/shared/billing';
import { toCalendarDate, type Clock } from '@argos/shared/dates';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { PAID_STATUSES, webhookEnvelopeSchema, type AsaasPayment, type WebhookEnvelope } from '../asaas/client.ts';
import type { Database } from '../db/client.ts';
import { asaasEvents, payments, subscriptions, tenants } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import type { TenantsService } from '../tenants/service.ts';
import { paymentConfirmedEmail } from './emails.ts';
import { billingActor, type BillingLifecycle } from './lifecycle.ts';
import type { BillingService, TenantRow } from './service.ts';
import type { SettingsService } from './settings.ts';

export interface EventQueue {
  enqueue(eventId: string): Promise<void>;
}

export interface BillingEventsDeps {
  db: Database;
  clock: Clock;
  settings: SettingsService;
  billing: BillingService;
  lifecycle: BillingLifecycle;
  tenants: TenantsService;
  alerts: AlertsService;
  mailer: Mailer;
}

export type IngestResult = { ok: true; duplicate: boolean } | { ok: false; reason: 'unauthorized' | 'invalid' };

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_ATTEMPTS = 10;

export class BillingEvents {
  readonly #deps: BillingEventsDeps;
  #queue: EventQueue | null = null;

  constructor(deps: BillingEventsDeps) {
    this.#deps = deps;
  }

  setQueue(queue: EventQueue): void {
    this.#queue = queue;
  }

  /** Recebe o webhook. Só a autenticação e o envelope são conferidos aqui; o resto vai para a fila. */
  async ingest(token: string | undefined, body: unknown): Promise<IngestResult> {
    const expected = await this.#deps.settings.webhookToken();
    if (!expected || !token || !sameToken(token, expected)) return { ok: false, reason: 'unauthorized' };
    const envelope = webhookEnvelopeSchema.safeParse(body);
    if (!envelope.success) return { ok: false, reason: 'invalid' };
    return this.record(envelope.data, 'webhook', { ...(body as Record<string, unknown>) });
  }

  /** Grava um evento (do webhook ou sintetizado pela reconciliação) e enfileira o processamento. */
  async record(
    envelope: WebhookEnvelope,
    source: 'webhook' | 'reconciliation',
    payload: Record<string, unknown> = { ...envelope },
  ): Promise<{ ok: true; duplicate: boolean }> {
    const inserted = await this.#deps.db
      .insert(asaasEvents)
      .values({ id: envelope.id, event: envelope.event, payload, source })
      .onConflictDoNothing({ target: asaasEvents.id })
      .returning({ id: asaasEvents.id });
    if (inserted.length === 0) return { ok: true, duplicate: true };
    if (this.#queue) {
      await this.#queue.enqueue(envelope.id);
    } else {
      // Sem fila (testes, CLI): processa em seguida; a falha fica em `last_error` e o job repete.
      await this.process(envelope.id).catch(() => undefined);
    }
    return { ok: true, duplicate: false };
  }

  /** Processa os eventos que ficaram pendentes (fila perdida, erro transitório). */
  async processPending(limit = 100): Promise<number> {
    const rows = await this.#deps.db
      .select({ id: asaasEvents.id })
      .from(asaasEvents)
      .where(and(isNull(asaasEvents.processedAt), lt(asaasEvents.attempts, MAX_ATTEMPTS)))
      .orderBy(asc(asaasEvents.receivedAt))
      .limit(limit);
    for (const row of rows) await this.process(row.id);
    return rows.length;
  }

  async process(eventId: string): Promise<void> {
    const { db, clock } = this.#deps;
    const [row] = await db.select().from(asaasEvents).where(eq(asaasEvents.id, eventId));
    if (!row || row.processedAt) return;
    await db
      .update(asaasEvents)
      .set({ attempts: sql`${asaasEvents.attempts} + 1` })
      .where(eq(asaasEvents.id, eventId));
    try {
      const envelope = webhookEnvelopeSchema.parse(row.payload);
      await this.#handle(envelope);
      await db
        .update(asaasEvents)
        .set({ processedAt: clock.now(), lastError: null })
        .where(eq(asaasEvents.id, eventId));
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      await db
        .update(asaasEvents)
        .set({ lastError: text.slice(0, 2000) })
        .where(eq(asaasEvents.id, eventId));
      if (row.attempts + 1 >= MAX_ATTEMPTS) {
        await this.#deps.alerts.open({
          dedupeKey: `asaas_event_failed:${eventId}`,
          kind: 'asaas_event_failed',
          severity: 'critical',
          message: `Evento ${row.event} (${eventId}) do Asaas falhou ${MAX_ATTEMPTS} vezes: ${text}`,
        });
      }
      throw error;
    }
  }

  /** Acha o tenant de uma cobrança: referência externa, espelho local ou assinatura. */
  async #tenantForPayment(payment: AsaasPayment): Promise<TenantRow | null> {
    const { db } = this.#deps;
    const candidates: string[] = [];
    if (payment.externalReference) candidates.push(payment.externalReference);
    const [mirror] = await db
      .select({ tenantId: payments.tenantId })
      .from(payments)
      .where(eq(payments.asaasPaymentId, payment.id));
    if (mirror) candidates.push(mirror.tenantId);
    if (payment.subscription) {
      const [sub] = await db
        .select({ tenantId: subscriptions.tenantId })
        .from(subscriptions)
        .where(eq(subscriptions.asaasSubscriptionId, payment.subscription));
      if (sub) candidates.push(sub.tenantId);
    }
    for (const id of candidates) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, id));
      if (tenant) return tenant;
    }
    const [byCustomer] = await db.select().from(tenants).where(eq(tenants.asaasCustomerId, payment.customer));
    return byCustomer ?? null;
  }

  async #handle(envelope: WebhookEnvelope): Promise<void> {
    if (envelope.event.startsWith('PAYMENT_') && envelope.payment) {
      await this.#handlePayment(envelope.event, envelope.payment);
      return;
    }
    if (envelope.event.startsWith('SUBSCRIPTION_') && envelope.subscription) {
      await this.#handleSubscription(envelope.event, envelope.subscription.id);
      return;
    }
    if (envelope.event.startsWith('INVOICE_') && envelope.invoice) {
      const invoice = envelope.invoice;
      const tenantId = await this.#tenantForInvoice(invoice.payment ?? null, invoice.externalReference ?? null);
      if (!tenantId) return;
      await this.#deps.billing.upsertInvoice(tenantId, invoice);
      if (envelope.event === 'INVOICE_ERROR' || invoice.status === 'ERROR') {
        await this.#deps.alerts.open({
          dedupeKey: `invoice_error:${invoice.id}`,
          kind: 'invoice_error',
          severity: 'warning',
          message: `NFS-e ${invoice.id} com erro: ${invoice.statusDescription ?? 'sem descrição do Asaas'}`,
          tenantId,
        });
      } else if (envelope.event === 'INVOICE_AUTHORIZED') {
        await this.#deps.alerts.resolveKey(`invoice_error:${invoice.id}`);
      }
    }
  }

  async #tenantForInvoice(paymentId: string | null, externalReference: string | null): Promise<string | null> {
    if (paymentId) {
      const [row] = await this.#deps.db
        .select({ tenantId: payments.tenantId })
        .from(payments)
        .where(eq(payments.asaasPaymentId, paymentId));
      if (row) return row.tenantId;
    }
    if (externalReference && /^[0-9a-f-]{36}$/i.test(externalReference)) {
      const [row] = await this.#deps.db
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.id, externalReference));
      if (row) return row.id;
    }
    return null;
  }

  async #handlePayment(event: string, payment: AsaasPayment): Promise<void> {
    const tenant = await this.#tenantForPayment(payment);
    if (!tenant) {
      await this.#deps.alerts.open({
        dedupeKey: `asaas_unknown_payment:${payment.id}`,
        kind: 'asaas_unknown_payment',
        severity: 'info',
        message: `Cobrança ${payment.id} do Asaas sem cliente correspondente no master (${event}).`,
      });
      return;
    }
    const deleted = event === 'PAYMENT_DELETED' ? { ...payment, deleted: true } : payment;
    const { row, previousStatus } = await this.#deps.billing.upsertPayment(tenant.id, deleted);
    const wasPaid = previousStatus !== null && PAID_STATUSES.has(previousStatus);

    switch (event) {
      case 'PAYMENT_CREATED':
      case 'PAYMENT_RESTORED':
        // Cobrança nova do ciclo: abate créditos e ajustes pendentes.
        if (row.kind === 'subscription') await this.#deps.billing.applyAdjustments(tenant.id);
        return;
      case 'PAYMENT_CONFIRMED':
      case 'PAYMENT_RECEIVED':
        if (!wasPaid) await this.#onPaid(tenant, row.kind);
        return;
      case 'PAYMENT_OVERDUE':
        await this.#onOverdue(tenant);
        return;
      case 'PAYMENT_REFUNDED':
      case 'PAYMENT_PARTIALLY_REFUNDED':
      case 'PAYMENT_CHARGEBACK_REQUESTED':
      case 'PAYMENT_CHARGEBACK_DISPUTE':
        await this.#deps.alerts.open({
          dedupeKey: `payment_dispute:${payment.id}`,
          kind: 'payment_dispute',
          severity: 'critical',
          message: `${event} na cobrança ${payment.id} de ${tenant.slug}: análise manual necessária.`,
          tenantId: tenant.id,
        });
        return;
      case 'PAYMENT_DELETED':
        // Cobrança vencida excluída: se não sobrou atraso, o cliente suspenso por atraso volta.
        await this.#reactivateIfSettled(tenant);
        return;
      default:
        return;
    }
  }

  async #onPaid(tenant: TenantRow, kind: string): Promise<void> {
    const { tenants: tenantsService, billing } = this.#deps;
    if (tenant.status === 'pending_payment') {
      await tenantsService.transition(
        billingActor,
        tenant.id,
        'provisioning',
        'Primeiro pagamento confirmado no Asaas',
      );
      await this.#deps.mailer.send(
        paymentConfirmedEmail({ to: tenant.billingEmail, name: tenant.contactName, company: tenant.displayName }),
      );
    } else {
      await this.#reactivateIfSettled(tenant);
    }
    if (kind === 'subscription' && tenant.billingMode === 'discount' && tenant.discount?.months) {
      // Mais um ciclo pago com desconto; ao acabar os N meses, a assinatura volta ao preço cheio.
      const [updated] = await this.#deps.db
        .update(tenants)
        .set({ discountCyclesUsed: sql`${tenants.discountCyclesUsed} + 1` })
        .where(eq(tenants.id, tenant.id))
        .returning();
      if (
        updated &&
        !discountStillActive({ mode: 'discount', discount: tenant.discount }, updated.discountCyclesUsed)
      ) {
        await billing.syncSubscriptionValue(billingActor, tenant.id, 'fim do período de desconto');
      }
    }
  }

  /** Reativa na hora quem estava suspenso por atraso e não tem mais nada vencido. */
  async #reactivateIfSettled(tenant: TenantRow): Promise<void> {
    if (tenant.status !== 'suspended' || tenant.suspensionCause !== 'billing') return;
    if (await this.#deps.billing.hasOverduePayments(tenant.id)) return;
    await this.#deps.tenants.transition(billingActor, tenant.id, 'active', 'Pagamento confirmado no Asaas');
  }

  /** Atraso suspende na hora, salvo prazo extra concedido pelo dono (seção 4.4). */
  async #onOverdue(tenant: TenantRow): Promise<void> {
    if (tenant.status !== 'active' || tenant.billingMode === 'courtesy') {
      if (tenant.status === 'suspended') await this.#deps.lifecycle.syncEngine(tenant);
      return;
    }
    const today = toCalendarDate(this.#deps.clock.now());
    if (tenant.graceUntil && tenant.graceUntil >= today) return;
    await this.#deps.tenants.transition(billingActor, tenant.id, 'suspended', 'Fatura vencida no Asaas', {
      cause: 'billing',
    });
  }

  async #handleSubscription(event: string, asaasSubscriptionId: string): Promise<void> {
    const { db, clock } = this.#deps;
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.asaasSubscriptionId, asaasSubscriptionId));
    if (!subscription) return;
    if (event !== 'SUBSCRIPTION_DELETED' && event !== 'SUBSCRIPTION_INACTIVATED') return;
    await db
      .update(subscriptions)
      .set({ status: event === 'SUBSCRIPTION_DELETED' ? 'deleted' : 'inactive', updatedAt: clock.now() })
      .where(eq(subscriptions.id, subscription.id));
    if (subscription.canceledByUs) return;
    // Cancelada fora do master (painel do Asaas): o tenant é cancelado e o dono é avisado.
    const tenant = await this.#deps.billing.tenant(subscription.tenantId);
    await this.#deps.alerts.open({
      dedupeKey: `subscription_removed:${subscription.asaasSubscriptionId}`,
      kind: 'subscription_removed',
      severity: 'warning',
      message: `A assinatura de ${tenant.slug} foi ${event === 'SUBSCRIPTION_DELETED' ? 'excluída' : 'inativada'} no Asaas.`,
      tenantId: tenant.id,
    });
    if (tenant.status === 'active' || tenant.status === 'suspended' || tenant.status === 'pending_payment') {
      await this.#deps.tenants.transition(billingActor, tenant.id, 'canceled', 'Assinatura encerrada no Asaas');
    }
  }
}
