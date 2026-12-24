/**
 * Reações da cobrança ao ciclo de vida do tenant (hooks do `TenantsService`): assinatura criada no
 * cadastro manual, valor ajustado na troca de modo de cobrança, assinatura cancelada no cancelamento
 * e engine bloqueado/liberado na suspensão/reativação. Falhas viram alerta (e o job de sincronização
 * repete a suspensão); a mudança do tenant em si já foi gravada.
 */
import { addDays, toCalendarDate, type Clock } from '@argos/shared/dates';
import { eq } from 'drizzle-orm';
import { systemActor, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { plans, silos } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import type { SiloControl } from '../silos/control.ts';
import type { TenantHooks, TenantRow } from '../tenants/service.ts';
import type { TenantStatus } from '../tenants/state-machine.ts';
import { reactivatedEmail, suspendedEmail } from './emails.ts';
import type { BillingService } from './service.ts';
import type { SettingsService } from './settings.ts';

export interface LifecycleDeps {
  db: Database;
  clock: Clock;
  billing: BillingService;
  settings: SettingsService;
  silos: SiloControl;
  alerts: AlertsService;
  mailer: Mailer;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BillingLifecycle implements TenantHooks {
  readonly #deps: LifecycleDeps;

  constructor(deps: LifecycleDeps) {
    this.#deps = deps;
  }

  get silos(): SiloControl {
    return this.#deps.silos;
  }

  async #guard(tenant: TenantRow, what: string, action: () => Promise<void>): Promise<void> {
    try {
      await action();
      await this.#deps.alerts.resolveKey(`billing_sync:${what}:${tenant.id}`);
    } catch (error) {
      await this.#deps.alerts.open({
        dedupeKey: `billing_sync:${what}:${tenant.id}`,
        kind: 'billing_sync',
        severity: 'warning',
        message: `Cobrança de ${tenant.slug}: falha ao ${what}: ${message(error)}`,
        tenantId: tenant.id,
      });
    }
  }

  async #trialDays(tenant: TenantRow): Promise<number> {
    const [plan] = await this.#deps.db
      .select({ trialDays: plans.trialDays })
      .from(plans)
      .where(eq(plans.id, tenant.planId));
    return plan?.trialDays ?? 0;
  }

  /** Primeira cobrança de um tenant pago: no fim do teste, se houver; senão em N dias (cadastro manual). */
  async firstDueDate(tenant: TenantRow, defaultDays: number): Promise<string> {
    const today = toCalendarDate(this.#deps.clock.now());
    const trial = await this.#trialDays(tenant);
    return addDays(today, trial > 0 ? trial : defaultDays);
  }

  async afterCreate(actor: Actor, tenant: TenantRow): Promise<void> {
    // A compra pelo site cria a assinatura no próprio fluxo (precisa devolver o link de pagamento).
    if (tenant.origin === 'checkout' || tenant.billingMode === 'courtesy') return;
    await this.#guard(tenant, 'criar a assinatura', async () => {
      if (!(await this.#deps.settings.asaasConfigured())) {
        throw new Error('o Asaas não está configurado; crie a assinatura pela página do cliente depois de configurar');
      }
      const settings = await this.#deps.settings.billing();
      const { firstPayment } = await this.#deps.billing.startSubscription(actor, tenant.id, {
        firstDueDate: await this.firstDueDate(tenant, settings.manual_first_due_days),
      });
      await this.#deps.billing.sendFirstPaymentEmail(tenant.id, firstPayment);
    });
  }

  async afterBillingChange(actor: Actor, tenant: TenantRow, previous: TenantRow): Promise<void> {
    const toCourtesy = tenant.billingMode === 'courtesy';
    const fromCourtesy = previous.billingMode === 'courtesy';
    if (toCourtesy && !fromCourtesy) {
      await this.#guard(tenant, 'cancelar a assinatura', () =>
        this.#deps.billing.cancelSubscription(actor, tenant.id, 'cliente passou para cortesia'),
      );
      return;
    }
    if (!toCourtesy && fromCourtesy) {
      if (tenant.status === 'canceled' || tenant.status === 'deleted') return;
      await this.#guard(tenant, 'criar a assinatura', async () => {
        const settings = await this.#deps.settings.billing();
        const { firstPayment } = await this.#deps.billing.startSubscription(actor, tenant.id, {
          firstDueDate: addDays(toCalendarDate(this.#deps.clock.now()), settings.manual_first_due_days),
        });
        await this.#deps.billing.sendFirstPaymentEmail(tenant.id, firstPayment);
      });
      return;
    }
    if (!toCourtesy) {
      await this.#guard(tenant, 'atualizar o valor da assinatura', () =>
        this.#deps.billing.syncSubscriptionValue(actor, tenant.id, 'modo de cobrança alterado'),
      );
    }
  }

  async afterTransition(actor: Actor, tenant: TenantRow, from: TenantStatus): Promise<void> {
    const to = tenant.status;
    if (to === 'canceled') {
      await this.#guard(tenant, 'cancelar a assinatura', () =>
        this.#deps.billing.cancelSubscription(actor, tenant.id, 'cliente cancelado'),
      );
    }
    if (to === 'active' && from === 'canceled' && tenant.billingMode !== 'courtesy') {
      await this.#guard(tenant, 'recriar a assinatura', async () => {
        const settings = await this.#deps.settings.billing();
        const { firstPayment } = await this.#deps.billing.startSubscription(actor, tenant.id, {
          firstDueDate: addDays(toCalendarDate(this.#deps.clock.now()), settings.manual_first_due_days),
        });
        await this.#deps.billing.sendFirstPaymentEmail(tenant.id, firstPayment);
      });
    }
    if (to === 'suspended' || to === 'canceled' || ((from === 'suspended' || from === 'canceled') && to === 'active')) {
      await this.syncEngine(tenant);
    }
    if (to === 'suspended' && tenant.suspensionCause === 'billing') {
      await this.#guard(tenant, 'avisar a suspensão', () => this.sendSuspendedEmail(tenant, false));
    }
    if (to === 'active' && from === 'suspended' && actor.kind === 'system') {
      await this.#guard(tenant, 'avisar a reativação', async () => {
        const silo = await this.#deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenant.id) });
        await this.#deps.mailer.send(
          reactivatedEmail({
            to: tenant.billingEmail,
            name: tenant.contactName,
            company: tenant.displayName,
            consoleUrl: silo?.publicUrl ?? null,
          }),
        );
      });
    }
  }

  /** Leva ao engine o estado do tenant (com a fatura em aberto na tela de bloqueio). */
  async syncEngine(tenant: TenantRow): Promise<void> {
    await this.#guard(tenant, 'sincronizar a suspensão no engine', async () => {
      const openInvoice = await this.#deps.billing.openInvoiceFor(tenant.id).catch(() => null);
      await this.#deps.silos.syncSuspension(tenant, {
        reason:
          tenant.status === 'canceled'
            ? 'Conta cancelada'
            : tenant.status === 'suspended'
              ? tenant.suspensionCause === 'billing'
                ? 'Fatura em atraso'
                : tenant.suspensionCause === 'courtesy'
                  ? 'Fim do período de cortesia'
                  : 'Conta suspensa pela equipe do Argos Mail'
              : 'Conta reativada',
        openInvoice,
      });
    });
  }

  async sendSuspendedEmail(tenant: TenantRow, weekly: boolean): Promise<void> {
    const invoice = await this.#deps.billing.openInvoiceFor(tenant.id).catch(() => null);
    if (!invoice) return;
    await this.#deps.mailer.send(
      suspendedEmail(
        {
          to: tenant.billingEmail,
          name: tenant.contactName,
          company: tenant.displayName,
          amountCents: invoice.amount_cents,
          dueDate: invoice.due_date,
          paymentUrl: invoice.invoice_url,
        },
        weekly,
      ),
    );
  }
}

export const billingActor = systemActor('cobrança');
