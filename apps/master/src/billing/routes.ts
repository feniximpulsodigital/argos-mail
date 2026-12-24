/** Rotas do painel para configurações da plataforma, cobrança de cada cliente e o painel financeiro. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../http/session.ts';
import type { Dunning } from './dunning.ts';
import type { FinanceService } from './finance.ts';
import type { PlanChangeService, PlanChangeSimulation } from './plan-change.ts';
import { priceMigrationSchema, type PriceMigrationService } from './price-migration.ts';
import type { BillingService, PaymentRow } from './service.ts';
import {
  asaasConnectionSchema,
  billingSettingsSchema,
  costSettingsSchema,
  fiscalSettingsSchema,
  type SettingsService,
} from './settings.ts';

const idParams = z.object({ id: z.uuid() });
const reason = z.string().trim().min(1).max(500);
const planChangeSchema = z.object({ plan_id: z.uuid(), billing_cycle: z.enum(['monthly', 'yearly']) });

export interface BillingRoutesDeps {
  settings: SettingsService;
  billing: BillingService;
  planChange: PlanChangeService;
  finance: FinanceService;
  dunning: Dunning;
  priceMigrations: PriceMigrationService;
}

function serializePayment(payment: PaymentRow) {
  return {
    id: payment.id,
    asaas_payment_id: payment.asaasPaymentId,
    kind: payment.kind,
    value_cents: payment.valueCents,
    credit_applied_cents: payment.creditAppliedCents,
    status: payment.status,
    due_date: payment.dueDate,
    paid_on: payment.paidOn,
    description: payment.description,
    invoice_url: payment.invoiceUrl,
    bank_slip_url: payment.bankSlipUrl,
    deleted: payment.deleted,
  };
}

function serializeSimulation(s: PlanChangeSimulation) {
  return {
    from_plan: {
      id: s.fromPlan.id,
      name: s.fromPlan.name,
      billing_cycle: s.fromPlan.cycle,
      value_cents: s.fromPlan.valueCents,
    },
    to_plan: { id: s.toPlan.id, name: s.toPlan.name, billing_cycle: s.toPlan.cycle, value_cents: s.toPlan.valueCents },
    outcome: s.outcome,
    amount_cents: s.amountCents,
    remaining_days: s.remainingDays,
    cycle_days: s.cycleDays,
    new_value_from: s.newValueFrom,
    charge_due_date: s.chargeDueDate,
    blockers: s.blockers,
  };
}

export function registerBillingRoutes(app: FastifyInstance, deps: BillingRoutesDeps): void {
  const { settings, billing, planChange, finance } = deps;

  // --- Configurações da plataforma -----------------------------------------------------------

  app.get('/api/settings', async (request) => {
    requireActor(request);
    return settings.view();
  });

  app.put('/api/settings/asaas', async (request) => {
    const { actor } = requireActor(request);
    await settings.updateAsaas(actor, asaasConnectionSchema.parse(request.body));
    return settings.view();
  });

  app.post('/api/settings/asaas/webhook', async (request) => {
    const { actor } = requireActor(request);
    return settings.connectWebhook(actor);
  });

  app.post('/api/settings/asaas/webhook/reactivation', async (request, reply) => {
    const { actor } = requireActor(request);
    await settings.reactivateWebhook(actor);
    return reply.status(204).send();
  });

  app.get('/api/settings/municipal-services', async (request) => {
    requireActor(request);
    const { q } = z.object({ q: z.string().trim().min(2).max(100) }).parse(request.query);
    const services = await (await settings.asaas()).listMunicipalServices(q);
    return { data: services };
  });

  app.put('/api/settings/fiscal', async (request) => {
    const { actor } = requireActor(request);
    await settings.updateFiscal(actor, fiscalSettingsSchema.parse(request.body));
    return settings.view();
  });

  app.put('/api/settings/billing', async (request) => {
    const { actor } = requireActor(request);
    await settings.updateBilling(actor, billingSettingsSchema.parse(request.body));
    return settings.view();
  });

  app.put('/api/settings/costs', async (request) => {
    const { actor } = requireActor(request);
    await settings.updateCosts(actor, costSettingsSchema.parse(request.body));
    return settings.view();
  });

  // --- Cobrança de um cliente ----------------------------------------------------------------

  app.get('/api/tenants/:id/billing-overview', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    const overview = await billing.overview(id);
    return {
      cycle_value_cents: overview.cycleValueCents,
      pending_adjustment_cents: overview.pendingAdjustmentCents,
      grace_until: overview.tenant.graceUntil,
      suspension_cause: overview.tenant.suspensionCause,
      suspended_at: overview.tenant.suspendedAt?.toISOString() ?? null,
      discount_cycles_used: overview.tenant.discountCyclesUsed,
      asaas_customer_id: overview.tenant.asaasCustomerId,
      subscription: overview.subscription && {
        asaas_subscription_id: overview.subscription.asaasSubscriptionId,
        billing_cycle: overview.subscription.cycle,
        value_cents: overview.subscription.valueCents,
        status: overview.subscription.status,
        invoice_settings_configured: overview.subscription.invoiceSettingsConfigured,
      },
      payments: overview.payments.map(serializePayment),
      invoices: overview.invoices.map((invoice) => ({
        id: invoice.id,
        asaas_invoice_id: invoice.asaasInvoiceId,
        asaas_payment_id: invoice.asaasPaymentId,
        status: invoice.status,
        value_cents: invoice.valueCents,
        number: invoice.number,
        pdf_url: invoice.pdfUrl,
        xml_url: invoice.xmlUrl,
        status_description: invoice.statusDescription,
      })),
    };
  });

  app.post('/api/tenants/:id/subscription', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const payment = await billing.createSubscriptionManually(actor, id);
    return reply.status(201).send({ first_payment: payment && serializePayment(payment) });
  });

  app.put('/api/tenants/:id/grace', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = z.object({ until: z.iso.date().nullable(), reason }).parse(request.body);
    const tenant = await billing.grantGrace(actor, id, body.until, body.reason);
    return { grace_until: tenant.graceUntil };
  });

  app.post('/api/tenants/:id/plan-change-simulations', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = planChangeSchema.parse(request.body);
    return serializeSimulation(await planChange.simulate(id, { planId: body.plan_id, cycle: body.billing_cycle }));
  });

  app.post('/api/tenants/:id/plan-changes', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = planChangeSchema.extend({ reason }).parse(request.body);
    return serializeSimulation(
      await planChange.apply(actor, id, { planId: body.plan_id, cycle: body.billing_cycle }, body.reason),
    );
  });

  // --- Migrar assinantes para o preço atual do plano (seção 3.6) -------------------------------

  app.get('/api/plans/:id/price-migrations', async (request) => {
    requireActor(request);
    const { id } = idParams.parse(request.params);
    return { data: await deps.priceMigrations.list(id), preview: await deps.priceMigrations.preview(id) };
  });

  app.post('/api/plans/:id/price-migrations', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    const body = priceMigrationSchema.parse(request.body ?? {});
    return reply.status(201).send(await deps.priceMigrations.schedule(actor, id, body));
  });

  app.delete('/api/price-migrations/:id', async (request) => {
    const { actor } = requireActor(request);
    const { id } = idParams.parse(request.params);
    return deps.priceMigrations.cancel(actor, id);
  });

  // --- Painel financeiro ---------------------------------------------------------------------

  app.get('/api/finance/summary', async (request) => {
    const { actor } = requireActor(request);
    return finance.summary(actor);
  });

  app.get('/api/finance/margins', async (request) => {
    const { actor } = requireActor(request);
    return finance.margins(actor);
  });

  app.post('/api/finance/reconciliations', async (request) => {
    const { actor } = requireActor(request);
    await finance.summary(actor); // mesma permissão (finance.read) para disparar a conferência
    return deps.dunning.reconcile();
  });
}
