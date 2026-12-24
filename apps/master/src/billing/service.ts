/**
 * Cobrança de um tenant no Asaas (seções 3.2 e 4): cliente, assinatura por modo de cobrança, espelho
 * local das cobranças e notas, cobranças avulsas com NFS-e e ajustes na próxima fatura (crédito de
 * downgrade, pró-rata pequena). Cortesia nunca tem assinatura nem nota.
 */
import { effectivePriceCents, type BillingTerms } from '@argos/shared/billing';
import { addDays, toCalendarDate, type Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { OpenInvoice } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import {
  AsaasError,
  fromAsaasValue,
  PAID_STATUSES,
  type AsaasClient,
  type AsaasInvoice,
  type AsaasPayment,
  type InvoiceTaxes,
} from '../asaas/client.ts';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import {
  billingCredits,
  invoices,
  payments,
  planPriceVersions,
  plans,
  subscriptions,
  tenantEvents,
  tenants,
  type FiscalSettings,
} from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import { firstPaymentEmail } from './emails.ts';
import type { SettingsService } from './settings.ts';

export type TenantRow = typeof tenants.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;
export type SubscriptionRow = typeof subscriptions.$inferSelect;

export interface BillingDeps {
  db: Database;
  clock: Clock;
  settings: SettingsService;
  alerts: AlertsService;
  mailer: Mailer;
}

/** Termos de cobrança do tenant no formato das regras puras. */
export function termsOf(tenant: TenantRow): BillingTerms {
  switch (tenant.billingMode) {
    case 'custom_price':
      return { mode: 'custom_price', customPriceCents: tenant.customPriceCents ?? 0 };
    case 'discount':
      return tenant.discount ? { mode: 'discount', discount: tenant.discount } : { mode: 'standard' };
    case 'courtesy':
      return { mode: 'courtesy' };
    case 'standard':
      return { mode: 'standard' };
  }
}

export function taxesFrom(fiscal: FiscalSettings): InvoiceTaxes {
  const pct = (value: number) => value / 100;
  return {
    retainIss: fiscal.retain_iss,
    iss: pct(fiscal.iss_bp),
    pis: pct(fiscal.pis_bp),
    cofins: pct(fiscal.cofins_bp),
    csll: pct(fiscal.csll_bp),
    inss: pct(fiscal.inss_bp),
    ir: pct(fiscal.ir_bp),
  };
}

function municipalServiceOf(fiscal: FiscalSettings) {
  return {
    municipalServiceName: fiscal.municipal_service_name,
    ...(fiscal.municipal_service_id ? { municipalServiceId: fiscal.municipal_service_id } : {}),
    ...(fiscal.municipal_service_code ? { municipalServiceCode: fiscal.municipal_service_code } : {}),
  };
}

const UNPAID_OPEN = ['PENDING', 'OVERDUE'];

export class BillingService {
  readonly #deps: BillingDeps;

  constructor(deps: BillingDeps) {
    this.#deps = deps;
  }

  today() {
    return toCalendarDate(this.#deps.clock.now());
  }

  async tenant(id: string, executor: DbExecutor = this.#deps.db): Promise<TenantRow> {
    const [row] = await executor.select().from(tenants).where(eq(tenants.id, id));
    if (!row) throw problems.notFound('Cliente não encontrado.');
    return row;
  }

  async #event(tenantId: string, actor: Actor, reason: string, data?: Record<string, unknown>) {
    await this.#deps.db.insert(tenantEvents).values({
      id: uuidv7(),
      tenantId,
      kind: 'billing',
      actorUserId: actorUserId(actor),
      actorLabel: actor.label,
      reason,
      data: data ?? null,
    });
  }

  /** Preço de lista do plano na versão de preço do tenant, no ciclo dele. */
  async listPriceCents(tenant: Pick<TenantRow, 'priceVersionId' | 'billingCycle'>): Promise<number> {
    const [version] = await this.#deps.db
      .select()
      .from(planPriceVersions)
      .where(eq(planPriceVersions.id, tenant.priceVersionId));
    if (!version) throw problems.conflict('Versão de preço do cliente não encontrada.');
    return tenant.billingCycle === 'yearly' ? version.yearlyCents : version.monthlyCents;
  }

  /** Valor por ciclo que o tenant paga hoje (com desconto vigente ou preço personalizado). */
  async cycleValueCents(tenant: TenantRow): Promise<number> {
    return effectivePriceCents(await this.listPriceCents(tenant), termsOf(tenant), tenant.discountCyclesUsed);
  }

  async activeSubscription(tenantId: string, executor: DbExecutor = this.#deps.db): Promise<SubscriptionRow | null> {
    const [row] = await executor
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.tenantId, tenantId), eq(subscriptions.status, 'active')));
    return row ?? null;
  }

  async #planName(planId: string): Promise<string> {
    const [plan] = await this.#deps.db.select({ name: plans.name }).from(plans).where(eq(plans.id, planId));
    return plan?.name ?? 'Argos Mail';
  }

  /** Acha o cliente no Asaas pelo id do tenant ou pelo CPF/CNPJ antes de criar (a API aceita duplicados). */
  async ensureCustomer(client: AsaasClient, tenant: TenantRow): Promise<string> {
    if (tenant.asaasCustomerId) return tenant.asaasCustomerId;
    const byReference = await client.findCustomers({ externalReference: tenant.id });
    const byDocument = byReference.length > 0 ? [] : await client.findCustomers({ cpfCnpj: tenant.document });
    const existing =
      byReference[0] ?? byDocument.find((c) => !c.externalReference || c.externalReference === tenant.id);
    const customer =
      existing ??
      (await client.createCustomer({
        name: tenant.legalName,
        cpfCnpj: tenant.document,
        email: tenant.billingEmail,
        mobilePhone: tenant.phone ?? undefined,
        postalCode: tenant.address.postalCode,
        address: tenant.address.street,
        addressNumber: tenant.address.number,
        complement: tenant.address.complement,
        province: tenant.address.district,
        externalReference: tenant.id,
        municipalInscription: tenant.municipalRegistration ?? undefined,
        company: tenant.documentType === 'cnpj' ? tenant.legalName : undefined,
        // A régua de lembretes é do master (seção 4.4): sem emails duplicados do Asaas.
        notificationDisabled: true,
      }));
    await this.#deps.db.update(tenants).set({ asaasCustomerId: customer.id }).where(eq(tenants.id, tenant.id));
    return customer.id;
  }

  /**
   * Cria a assinatura do tenant no Asaas (idempotente: devolve a ativa, se houver) e configura a NFS-e
   * automática. Devolve a primeira cobrança, cujo `invoiceUrl` é o link de pagamento.
   */
  async startSubscription(
    actor: Actor,
    tenantId: string,
    options: { firstDueDate: string; successUrl?: string | undefined },
  ): Promise<{ subscription: SubscriptionRow; firstPayment: PaymentRow | null }> {
    const tenant = await this.tenant(tenantId);
    if (tenant.billingMode === 'courtesy') throw problems.conflict('Cliente em cortesia não tem assinatura.');
    const current = await this.activeSubscription(tenant.id);
    if (current) return { subscription: current, firstPayment: await this.#firstOpenPayment(tenant.id) };

    const value = await this.cycleValueCents(tenant);
    if (value <= 0) {
      throw problems.unprocessable('O valor da assinatura ficou zero; para não cobrar, use o modo cortesia.');
    }
    const client = await this.#deps.settings.asaas();
    const customer = await this.ensureCustomer(client, tenant);
    const planName = await this.#planName(tenant.planId);
    const remote = await client.createSubscription({
      customer,
      valueCents: value,
      nextDueDate: options.firstDueDate,
      cycle: tenant.billingCycle === 'yearly' ? 'YEARLY' : 'MONTHLY',
      description: `Argos Mail — plano ${planName} (${tenant.slug})`,
      externalReference: tenant.id,
      successUrl: options.successUrl,
    });
    const [subscription] = await this.#deps.db
      .insert(subscriptions)
      .values({
        id: uuidv7(),
        tenantId: tenant.id,
        asaasSubscriptionId: remote.id,
        cycle: tenant.billingCycle,
        valueCents: value,
        status: 'active',
      })
      .returning();
    if (!subscription) throw new Error('falha ao gravar a assinatura');
    await this.#event(tenant.id, actor, 'Assinatura criada no Asaas', {
      asaas_subscription_id: remote.id,
      value_cents: value,
    });
    await this.#configureInvoices(client, subscription);

    for (const payment of await client.listSubscriptionPayments(remote.id)) {
      await this.upsertPayment(tenant.id, payment);
    }
    return { subscription, firstPayment: await this.#firstOpenPayment(tenant.id) };
  }

  async #firstOpenPayment(tenantId: string): Promise<PaymentRow | null> {
    const [row] = await this.#deps.db
      .select()
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), inArray(payments.status, UNPAID_OPEN), eq(payments.deleted, false)))
      .orderBy(asc(payments.dueDate))
      .limit(1);
    return row ?? null;
  }

  /** NFS-e automática na confirmação do pagamento (seção 4.6). Sem dados fiscais, abre alerta. */
  async #configureInvoices(client: AsaasClient, subscription: SubscriptionRow): Promise<void> {
    const fiscal = await this.#deps.settings.fiscal();
    if (!fiscal) {
      await this.#deps.alerts.open({
        dedupeKey: 'fiscal_settings_missing',
        kind: 'fiscal_settings_missing',
        severity: 'warning',
        message:
          'Preencha os dados fiscais (Configurações → NFS-e): as assinaturas novas estão sem emissão automática de nota.',
      });
      return;
    }
    try {
      await client.setSubscriptionInvoiceSettings(
        subscription.asaasSubscriptionId,
        { ...municipalServiceOf(fiscal), observations: fiscal.observations, taxes: taxesFrom(fiscal) },
        subscription.invoiceSettingsConfigured ? 'update' : 'create',
      );
      await this.#deps.db
        .update(subscriptions)
        .set({ invoiceSettingsConfigured: true })
        .where(eq(subscriptions.id, subscription.id));
    } catch (error) {
      await this.#deps.alerts.open({
        dedupeKey: `invoice_settings:${subscription.tenantId}`,
        kind: 'invoice_error',
        severity: 'warning',
        message: `Não foi possível configurar a NFS-e da assinatura: ${error instanceof Error ? error.message : String(error)}`,
        tenantId: subscription.tenantId,
      });
    }
  }

  /** Cancela a assinatura (marcada antes como "cancelada pelo master" para o webhook não cancelar o tenant). */
  async cancelSubscription(actor: Actor, tenantId: string, reason: string): Promise<void> {
    const subscription = await this.activeSubscription(tenantId);
    if (!subscription) return;
    await this.#deps.db
      .update(subscriptions)
      .set({ status: 'deleted', canceledByUs: true, updatedAt: this.#deps.clock.now() })
      .where(eq(subscriptions.id, subscription.id));
    try {
      await (await this.#deps.settings.asaas()).deleteSubscription(subscription.asaasSubscriptionId);
    } catch (error) {
      if (!(error instanceof AsaasError && error.status === 404)) throw error;
    }
    await this.#event(tenantId, actor, `Assinatura cancelada: ${reason}`, {
      asaas_subscription_id: subscription.asaasSubscriptionId,
    });
  }

  /**
   * Leva à assinatura o valor (e o ciclo) atuais do tenant. `updatePendingPayments` também corrige a
   * cobrança pendente já gerada do próximo ciclo.
   */
  async syncSubscriptionValue(actor: Actor, tenantId: string, reason: string): Promise<void> {
    const tenant = await this.tenant(tenantId);
    const subscription = await this.activeSubscription(tenantId);
    if (!subscription || tenant.billingMode === 'courtesy') return;
    const value = await this.cycleValueCents(tenant);
    if (value === subscription.valueCents && tenant.billingCycle === subscription.cycle) return;
    await (
      await this.#deps.settings.asaas()
    ).updateSubscription(subscription.asaasSubscriptionId, {
      valueCents: value,
      cycle: tenant.billingCycle === 'yearly' ? 'YEARLY' : 'MONTHLY',
      updatePendingPayments: true,
    });
    await this.#deps.db
      .update(subscriptions)
      .set({ valueCents: value, cycle: tenant.billingCycle, updatedAt: this.#deps.clock.now() })
      .where(eq(subscriptions.id, subscription.id));
    for (const payment of await this.#pendingSubscriptionPayments(tenantId)) {
      await this.#deps.db
        .update(payments)
        .set({ valueCents: value - payment.creditAppliedCents, updatedAt: this.#deps.clock.now() })
        .where(eq(payments.id, payment.id));
    }
    await this.#event(tenantId, actor, `Valor da assinatura atualizado: ${reason}`, {
      value_cents: value,
      cycle: tenant.billingCycle,
    });
  }

  /** Grava ou atualiza o espelho local de uma cobrança do Asaas. */
  async upsertPayment(
    tenantId: string,
    payment: AsaasPayment,
    kind?: PaymentRow['kind'],
    executor: DbExecutor = this.#deps.db,
  ): Promise<{ row: PaymentRow; previousStatus: string | null }> {
    const [previous] = await executor.select().from(payments).where(eq(payments.asaasPaymentId, payment.id));
    const paidOn = PAID_STATUSES.has(payment.status)
      ? (payment.clientPaymentDate ?? payment.paymentDate ?? this.today())
      : (previous?.paidOn ?? null);
    const values = {
      tenantId,
      asaasSubscriptionId: payment.subscription ?? null,
      valueCents: fromAsaasValue(payment.value),
      status: payment.status,
      dueDate: payment.dueDate,
      description: payment.description ?? '',
      invoiceUrl: payment.invoiceUrl ?? null,
      bankSlipUrl: payment.bankSlipUrl ?? null,
      paidOn,
      deleted: payment.deleted === true,
      updatedAt: this.#deps.clock.now(),
    };
    const [row] = await executor
      .insert(payments)
      .values({
        id: uuidv7(),
        asaasPaymentId: payment.id,
        kind: kind ?? (payment.subscription ? 'subscription' : 'other'),
        ...values,
      })
      .onConflictDoUpdate({ target: payments.asaasPaymentId, set: { ...values, ...(kind ? { kind } : {}) } })
      .returning();
    if (!row) throw new Error('falha ao gravar a cobrança');
    return { row, previousStatus: previous?.status ?? null };
  }

  async upsertInvoice(tenantId: string, invoice: AsaasInvoice): Promise<void> {
    const values = {
      tenantId,
      asaasPaymentId: invoice.payment ?? null,
      status: invoice.status,
      valueCents: invoice.value !== undefined ? fromAsaasValue(invoice.value) : null,
      number: invoice.number ?? null,
      pdfUrl: invoice.pdfUrl ?? null,
      xmlUrl: invoice.xmlUrl ?? null,
      statusDescription: invoice.statusDescription ?? null,
      updatedAt: this.#deps.clock.now(),
    };
    await this.#deps.db
      .insert(invoices)
      .values({ id: uuidv7(), asaasInvoiceId: invoice.id, ...values })
      .onConflictDoUpdate({ target: invoices.asaasInvoiceId, set: values });
  }

  /**
   * Cobrança avulsa (pró-rata de upgrade, excedente) com NFS-e agendada para a data do vencimento.
   * Sem dados fiscais a cobrança sai sem nota e fica um alerta.
   */
  async createCharge(
    actor: Actor,
    tenantId: string,
    input: { kind: 'proration' | 'overage' | 'other'; valueCents: number; dueDate: string; description: string },
  ): Promise<PaymentRow> {
    const tenant = await this.tenant(tenantId);
    if (tenant.billingMode === 'courtesy') throw problems.conflict('Cliente em cortesia não recebe cobranças.');
    const client = await this.#deps.settings.asaas();
    const customer = await this.ensureCustomer(client, tenant);
    const remote = await client.createPayment({
      customer,
      valueCents: input.valueCents,
      dueDate: input.dueDate,
      description: input.description,
      externalReference: tenant.id,
    });
    const { row } = await this.upsertPayment(tenant.id, remote, input.kind);
    await this.#event(tenant.id, actor, `Cobrança avulsa criada: ${input.description}`, {
      asaas_payment_id: remote.id,
      value_cents: input.valueCents,
      kind: input.kind,
    });

    const fiscal = await this.#deps.settings.fiscal();
    if (!fiscal) {
      await this.#deps.alerts.open({
        dedupeKey: 'fiscal_settings_missing',
        kind: 'fiscal_settings_missing',
        severity: 'warning',
        message: 'Preencha os dados fiscais (Configurações → NFS-e): cobranças avulsas estão saindo sem nota.',
      });
      return row;
    }
    try {
      const invoice = await client.createInvoice({
        payment: remote.id,
        serviceDescription: `${fiscal.service_description} — ${input.description}`,
        observations: fiscal.observations,
        valueCents: input.valueCents,
        effectiveDate: input.dueDate,
        externalReference: tenant.id,
        ...municipalServiceOf(fiscal),
        taxes: taxesFrom(fiscal),
      });
      await this.upsertInvoice(tenant.id, invoice);
    } catch (error) {
      await this.#deps.alerts.open({
        dedupeKey: `invoice_schedule:${remote.id}`,
        kind: 'invoice_error',
        severity: 'warning',
        message: `Não foi possível agendar a NFS-e da cobrança ${remote.id}: ${error instanceof Error ? error.message : String(error)}`,
        tenantId: tenant.id,
      });
    }
    return row;
  }

  async #pendingSubscriptionPayments(tenantId: string): Promise<PaymentRow[]> {
    return this.#deps.db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenantId),
          eq(payments.kind, 'subscription'),
          eq(payments.status, 'PENDING'),
          eq(payments.deleted, false),
          gte(payments.dueDate, this.today()),
        ),
      )
      .orderBy(asc(payments.dueDate));
  }

  /**
   * Registra um ajuste na próxima fatura: positivo = crédito (downgrade), negativo = débito (pró-rata
   * abaixo do mínimo de cobrança). Aplica logo se já houver cobrança pendente.
   */
  async addAdjustment(actor: Actor, tenantId: string, amountCents: number, reason: string): Promise<void> {
    if (amountCents === 0) return;
    await this.#deps.db.insert(billingCredits).values({
      id: uuidv7(),
      tenantId,
      amountCents,
      remainingCents: amountCents,
      reason,
    });
    await this.#event(tenantId, actor, `Ajuste na próxima fatura: ${reason}`, { amount_cents: amountCents });
    await this.applyAdjustments(tenantId);
  }

  /**
   * Abate os ajustes pendentes das cobranças pendentes da assinatura (`PUT /payments/{id}`). Crédito
   * maior que a cobrança exclui a cobrança (o ciclo fica pago pelo crédito) e o resto passa adiante.
   */
  async applyAdjustments(tenantId: string): Promise<void> {
    const { db, clock } = this.#deps;
    const pendingAdjustments = await db
      .select()
      .from(billingCredits)
      .where(and(eq(billingCredits.tenantId, tenantId), sql`${billingCredits.remainingCents} <> 0`))
      .orderBy(asc(billingCredits.createdAt));
    if (pendingAdjustments.length === 0) return;
    const targets = await this.#pendingSubscriptionPayments(tenantId);
    if (targets.length === 0) return;
    const client = await this.#deps.settings.asaas();

    for (const payment of targets) {
      const net = pendingAdjustments.reduce((sum, adjustment) => sum + adjustment.remainingCents, 0);
      if (net === 0) return;
      const coversAll = net >= payment.valueCents;
      const applied = coversAll ? payment.valueCents : net;
      if (coversAll) {
        await client.deletePayment(payment.asaasPaymentId);
        await db
          .update(payments)
          .set({ deleted: true, creditAppliedCents: payment.creditAppliedCents + applied, updatedAt: clock.now() })
          .where(eq(payments.id, payment.id));
      } else {
        const remote = await client.updatePayment(payment.asaasPaymentId, {
          valueCents: payment.valueCents - applied,
          dueDate: payment.dueDate,
        });
        await db
          .update(payments)
          .set({
            valueCents: fromAsaasValue(remote.value),
            creditAppliedCents: payment.creditAppliedCents + applied,
            updatedAt: clock.now(),
          })
          .where(eq(payments.id, payment.id));
      }
      // Consome primeiro os ajustes de sinal contrário (entram inteiros), depois na ordem de criação.
      let toConsume = applied;
      const sameSign = (a: { remainingCents: number }) => (Math.sign(a.remainingCents) === Math.sign(applied) ? 1 : 0);
      const ordered = [...pendingAdjustments].sort((a, b) => sameSign(a) - sameSign(b));
      for (const adjustment of ordered) {
        if (toConsume === 0) break;
        const take =
          Math.sign(adjustment.remainingCents) === Math.sign(toConsume)
            ? Math.sign(toConsume) * Math.min(Math.abs(adjustment.remainingCents), Math.abs(toConsume))
            : adjustment.remainingCents;
        adjustment.remainingCents -= take;
        toConsume -= take;
        await db
          .update(billingCredits)
          .set({ remainingCents: adjustment.remainingCents })
          .where(eq(billingCredits.id, adjustment.id));
      }
      await this.#event(tenantId, { kind: 'system', label: 'cobrança' }, 'Ajuste abatido da fatura', {
        asaas_payment_id: payment.asaasPaymentId,
        applied_cents: applied,
        payment_removed: coversAll,
      });
      if (!coversAll) return;
    }
  }

  /** Fatura em aberto mais antiga, para a tela de bloqueio do console (com PIX, se der). */
  async openInvoiceFor(tenantId: string): Promise<OpenInvoice | null> {
    const [payment] = await this.#deps.db
      .select()
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), inArray(payments.status, UNPAID_OPEN), eq(payments.deleted, false)))
      .orderBy(asc(payments.dueDate))
      .limit(1);
    if (!payment?.invoiceUrl) return null;
    const invoice: OpenInvoice = {
      amount_cents: payment.valueCents,
      due_date: payment.dueDate,
      invoice_url: payment.invoiceUrl,
      ...(payment.bankSlipUrl ? { boleto_url: payment.bankSlipUrl } : {}),
    };
    try {
      const pix = await (await this.#deps.settings.asaas()).getPixQrCode(payment.asaasPaymentId);
      invoice.pix_copy_paste = pix.payload;
      invoice.pix_qr_code_png_base64 = pix.encodedImage;
    } catch {
      // Sem PIX (conta sem chave, cobrança alterada): a tela mostra o link da fatura e o boleto.
    }
    return invoice;
  }

  async hasOverduePayments(tenantId: string): Promise<boolean> {
    const rows = await this.#deps.db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), eq(payments.status, 'OVERDUE'), eq(payments.deleted, false)))
      .limit(1);
    return rows.length > 0;
  }

  /** Prazo extra concedido pelo dono: atraso até a data não suspende (seção 4.4). */
  async grantGrace(actor: Actor, tenantId: string, until: string | null, reason: string): Promise<TenantRow> {
    await requirePermission(this.#deps.db, actor, 'billing.write', {
      action: 'billing.grace',
      targetType: 'tenant',
      targetId: tenantId,
    });
    if (until !== null && until < this.today()) throw problems.unprocessable('A data do prazo extra já passou.');
    const [row] = await this.#deps.db
      .update(tenants)
      .set({ graceUntil: until, updatedAt: this.#deps.clock.now() })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!row) throw problems.notFound('Cliente não encontrado.');
    await this.#event(
      tenantId,
      actor,
      until ? `Prazo extra até ${until}: ${reason}` : `Prazo extra removido: ${reason}`,
      { until },
    );
    await recordAudit(this.#deps.db, actor, {
      action: 'billing.grace',
      targetType: 'tenant',
      targetId: tenantId,
      details: { until, reason },
    });
    return row;
  }

  /** Cria a assinatura pelo painel (cliente criado sem Asaas configurado, cortesia que virou paga…). */
  async createSubscriptionManually(actor: Actor, tenantId: string): Promise<PaymentRow | null> {
    await requirePermission(this.#deps.db, actor, 'billing.write', {
      action: 'billing.subscription_create',
      targetType: 'tenant',
      targetId: tenantId,
    });
    const settings = await this.#deps.settings.billing();
    const { firstPayment } = await this.startSubscription(actor, tenantId, {
      firstDueDate: addDays(this.today(), settings.manual_first_due_days),
    });
    await this.sendFirstPaymentEmail(tenantId, firstPayment);
    return firstPayment;
  }

  async sendFirstPaymentEmail(tenantId: string, payment: PaymentRow | null): Promise<void> {
    if (!payment?.invoiceUrl) return;
    const tenant = await this.tenant(tenantId);
    await this.#deps.mailer.send(
      firstPaymentEmail({
        to: tenant.billingEmail,
        name: tenant.contactName,
        company: tenant.displayName,
        amountCents: payment.valueCents,
        dueDate: payment.dueDate,
        paymentUrl: payment.invoiceUrl,
      }),
    );
  }

  /** Resumo de cobrança para a página do cliente no master. */
  async overview(tenantId: string) {
    const { db } = this.#deps;
    const tenant = await this.tenant(tenantId);
    const [subscription, paymentRows, invoiceRows, adjustments] = await Promise.all([
      this.activeSubscription(tenantId),
      db.select().from(payments).where(eq(payments.tenantId, tenantId)).orderBy(desc(payments.dueDate)).limit(60),
      db.select().from(invoices).where(eq(invoices.tenantId, tenantId)).orderBy(desc(invoices.createdAt)).limit(60),
      db.select().from(billingCredits).where(eq(billingCredits.tenantId, tenantId)),
    ]);
    return {
      tenant,
      cycleValueCents: tenant.billingMode === 'courtesy' ? 0 : await this.cycleValueCents(tenant),
      subscription,
      payments: paymentRows,
      invoices: invoiceRows,
      pendingAdjustmentCents: adjustments.reduce((sum, a) => sum + a.remainingCents, 0),
    };
  }
}
