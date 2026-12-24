/**
 * Checkout do site (seção 3.10): captcha (Cloudflare Turnstile), tenant `pending_payment` (ou
 * `provisioning`, com teste grátis), cliente e assinatura no Asaas, e o link da fatura do próprio
 * Asaas para pagar (PIX, boleto ou cartão: dados de cartão nunca passam pelo nosso sistema).
 * O comprador acompanha o pedido com um token que só ele tem (guardado como hash).
 */
import { timingSafeEqual } from 'node:crypto';
import { addDays, toCalendarDate, type Clock } from '@argos/shared/dates';
import { generateToken, hashToken, HttpProblem, problems } from '@argos/server-kit';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { plans, provisioningRuns, provisioningSteps, silos, tenants } from '../db/schema.ts';
import { addressSchema } from '../tenants/schemas.ts';
import type { TenantsService } from '../tenants/service.ts';
import { billingActor } from './lifecycle.ts';
import type { BillingService } from './service.ts';
import type { SettingsService } from './settings.ts';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** Validação do token do Turnstile no servidor (`siteverify`). */
export class TurnstileVerifier {
  readonly #secret: string;
  readonly #fetch: typeof fetch;

  constructor(secret: string, fetchImpl: typeof fetch = fetch) {
    this.#secret = secret;
    this.#fetch = fetchImpl;
  }

  async verify(token: string, remoteIp: string | null): Promise<boolean> {
    const form = new URLSearchParams({ secret: this.#secret, response: token });
    if (remoteIp) form.set('remoteip', remoteIp);
    try {
      const response = await this.#fetch(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return false;
      const body = z.object({ success: z.boolean() }).safeParse(await response.json());
      return body.success && body.data.success;
    } catch {
      return false;
    }
  }
}

const text = (max: number) => z.string().trim().min(1).max(max);
const email = z.email().transform((value) => value.trim().toLowerCase());

export const checkoutSchema = z.object({
  plan_id: z.uuid(),
  billing_cycle: z.enum(['monthly', 'yearly']),
  slug: text(32),
  legal_name: text(200),
  display_name: z.string().trim().max(120).optional(),
  document: text(30),
  municipal_registration: z.string().trim().max(30).optional(),
  address: addressSchema,
  contact_name: text(120),
  contact_email: email,
  billing_email: email.optional(),
  phone: z.string().trim().max(30).optional(),
  accept_terms: z.literal(true, { error: 'É preciso aceitar os termos de uso e a política de privacidade.' }),
  captcha_token: z.string().min(1).max(4096),
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

export interface CheckoutDeps {
  db: Database;
  clock: Clock;
  tenants: TenantsService;
  billing: BillingService;
  settings: SettingsService;
  turnstile: TurnstileVerifier;
  /** Página do site que acompanha o pedido (o Asaas volta para ela depois do pagamento). */
  siteUrl: string;
}

export interface CheckoutResult {
  order_id: string;
  order_token: string;
  status: string;
  payment_url: string | null;
  trial_days: number;
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class CheckoutService {
  readonly #deps: CheckoutDeps;

  constructor(deps: CheckoutDeps) {
    this.#deps = deps;
  }

  orderPageUrl(orderId: string): string {
    return `${this.#deps.siteUrl.replace(/\/$/, '')}/pedido/?id=${orderId}`;
  }

  async start(input: CheckoutInput, remoteIp: string | null): Promise<CheckoutResult> {
    const { db, tenants: tenantsService, billing, settings } = this.#deps;
    if (!(await this.#deps.turnstile.verify(input.captcha_token, remoteIp))) {
      throw problems.unprocessable('Não foi possível confirmar que você não é um robô. Tente de novo.', [
        { path: 'captcha_token', message: 'captcha inválido' },
      ]);
    }
    if (!(await settings.asaasConfigured())) {
      throw problems.serviceUnavailable('As vendas estão temporariamente fechadas. Tente de novo mais tarde.');
    }

    const token = generateToken(32);
    const tenant = await tenantsService.createFromCheckout(
      {
        slug: input.slug,
        plan_id: input.plan_id,
        billing_cycle: input.billing_cycle,
        billing: { mode: 'standard' },
        legal_name: input.legal_name,
        display_name: input.display_name ?? input.legal_name,
        document: input.document,
        ...(input.municipal_registration ? { municipal_registration: input.municipal_registration } : {}),
        address: input.address,
        contact_name: input.contact_name,
        contact_email: input.contact_email,
        billing_email: input.billing_email ?? input.contact_email,
        ...(input.phone ? { phone: input.phone } : {}),
      },
      hashToken(token),
    );

    const [plan] = await db.select({ trialDays: plans.trialDays }).from(plans).where(eq(plans.id, tenant.planId));
    const trialDays = plan?.trialDays ?? 0;
    try {
      const today = toCalendarDate(this.#deps.clock.now());
      const { firstPayment } = await billing.startSubscription(billingActor, tenant.id, {
        firstDueDate: addDays(today, trialDays),
        successUrl: this.orderPageUrl(tenant.id),
      });
      return {
        order_id: tenant.id,
        order_token: token,
        status: tenant.status,
        payment_url: firstPayment?.invoiceUrl ?? null,
        trial_days: trialDays,
      };
    } catch (error) {
      // Sem assinatura o pedido não serve: cancela e libera o subdomínio para nova tentativa.
      if (tenant.status === 'pending_payment') {
        await tenantsService.transition(billingActor, tenant.id, 'canceled', 'Falha ao criar a cobrança no checkout');
        await tenantsService.releaseSlug(billingActor, tenant.id, 'falha no checkout');
      }
      if (error instanceof HttpProblem && error.problem.status < 500) throw error;
      throw problems.serviceUnavailable('Não foi possível gerar a cobrança agora. Tente de novo em alguns minutos.');
    }
  }

  /** Andamento do pedido para a página "estamos preparando sua conta". */
  async status(orderId: string, token: string) {
    const { db } = this.#deps;
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, orderId));
    if (!tenant?.checkoutTokenHash || !sameHash(hashToken(token), tenant.checkoutTokenHash)) {
      throw problems.notFound('Pedido não encontrado.');
    }
    const [silo] = await db.select({ publicUrl: silos.publicUrl }).from(silos).where(eq(silos.tenantId, tenant.id));
    const [run] = await db
      .select()
      .from(provisioningRuns)
      .where(eq(provisioningRuns.tenantId, tenant.id))
      .orderBy(desc(provisioningRuns.createdAt))
      .limit(1);
    const steps = run ? await db.select().from(provisioningSteps).where(eq(provisioningSteps.runId, run.id)) : [];
    const payment = tenant.status === 'pending_payment' ? await this.#deps.billing.openInvoiceFor(tenant.id) : null;
    return {
      order_id: tenant.id,
      status: tenant.status,
      slug: tenant.slug,
      payment_url: payment?.invoice_url ?? null,
      pix_copy_paste: payment?.pix_copy_paste ?? null,
      pix_qr_code_png_base64: payment?.pix_qr_code_png_base64 ?? null,
      progress: {
        done: steps.filter((s) => s.status === 'succeeded').length,
        total: steps.length,
        failed: run?.status === 'failed',
      },
      console_url: tenant.status === 'active' ? (silo?.publicUrl ?? null) : null,
    };
  }
}
