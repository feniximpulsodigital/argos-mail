/**
 * API interna do master chamada pelos engines (`/internal/heartbeat`, `/internal/usage-reports`,
 * `/internal/billing-summaries`). A requisição é assinada com o
 * segredo do silo: o `tenant_id` do corpo só serve para achar qual segredo conferir.
 */
import type { Clock } from '@argos/shared/dates';
import {
  billingSummaryBodySchema,
  type BillingSummary,
  heartbeatBodySchema,
  masterInternalRoutes,
  consoleDomainBodySchema,
  sendingDomainBodySchema,
  systemEmailBodySchema,
  usageReportBodySchema,
  verifyRequest,
  type NonceStore,
} from '@argos/shared/internal-api';
import { problems, type SecretBox } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { silos, usageDaily } from '../db/schema.ts';
import type { BillingService } from '../billing/service.ts';
import type { AlertsService } from './alerts.ts';
import type { SendingService } from '../sending/service.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { AiControlService } from '../ai/service.ts';
import type { SiloControl } from '../silos/control.ts';

const OPEN_PAYMENT = new Set(['PENDING', 'OVERDUE', 'AWAITING_RISK_ANALYSIS']);

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface HeartbeatDeps {
  db: Database;
  secretBox: SecretBox;
  nonceStore: NonceStore;
  alerts: AlertsService;
  clock: Clock;
  /** Resumo de cobrança para a página de plano do console; ausente nos testes sem cobrança. */
  billing?: Pick<BillingService, 'overview'>;
  /** Domínios de envio (Fase 5); ausente nos testes que não usam. */
  sending?: SendingService;
  /** Retransmite os emails de sistema dos silos (identidade da plataforma). */
  mailer?: Mailer;
  /** Alerta de consumo de IA fora do padrão a cada relatório de uso. */
  ai?: Pick<AiControlService, 'checkSpike'>;
  /** Emails de sistema por silo a cada 10 minutos (padrão 200). */
  systemEmailsPer10Minutes?: number;
  /** Domínio próprio do console pedido pelo silo. */
  silos?: Pick<SiloControl, 'setConsoleDomain'>;
}

/** Janela deslizante simples em memória: protege a reputação da identidade da plataforma. */
class SlidingWindow {
  readonly #hits = new Map<string, number[]>();
  readonly max: number;
  readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  allow(key: string, now: number): boolean {
    const recent = (this.#hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.max) {
      this.#hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.#hits.set(key, recent);
    return true;
  }
}

export async function registerInternalRoutes(app: FastifyInstance, deps: HeartbeatDeps): Promise<void> {
  await app.register((scope, _options, done) => {
    // Só neste escopo: guarda o corpo bruto, necessário para conferir a assinatura.
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body: Buffer, parsed) => {
      request.rawBody = body;
      try {
        parsed(null, body.length === 0 ? undefined : JSON.parse(body.toString('utf8')));
      } catch {
        parsed(Object.assign(new Error('JSON inválido'), { statusCode: 400 }), undefined);
      }
    });

    /** Confere a assinatura com o segredo do silo indicado no corpo. */
    async function verifiedSilo(request: FastifyRequest, label: string) {
      const tenantId = z.object({ tenant_id: z.uuid() }).safeParse(request.body);
      const silo = tenantId.success
        ? await deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId.data.tenant_id) })
        : undefined;
      // Mesma resposta para silo desconhecido e assinatura errada: não revela quais tenants existem.
      if (!silo) throw problems.unauthorized('Assinatura inválida.');
      const verification = await verifyRequest(
        { method: request.method, pathWithQuery: request.url, body: request.rawBody, headers: request.headers },
        {
          secrets: [deps.secretBox.decrypt(silo.internalSecretEnc)],
          nonceStore: deps.nonceStore,
          now: deps.clock.now(),
        },
      );
      if (!verification.ok) {
        request.log.warn({ reason: verification.reason, tenant_id: silo.tenantId }, `${label} recusado`);
        throw problems.unauthorized('Assinatura inválida.');
      }
      return silo;
    }

    scope.post(masterInternalRoutes.heartbeat.path, async (request) => {
      const silo = await verifiedSilo(request, 'heartbeat');
      const body = heartbeatBodySchema.parse(request.body);
      await deps.db
        .update(silos)
        .set({ lastHeartbeatAt: deps.clock.now(), engineVersion: body.version })
        .where(eq(silos.tenantId, silo.tenantId));
      await deps.alerts.resolveKey(`heartbeat_missing:${silo.tenantId}`);
      return { ok: true as const };
    });

    // Uso diário do engine (excedente, margem, checagem de downgrade). Reenvio do mesmo dia substitui.
    scope.post(masterInternalRoutes.usageReport.path, async (request) => {
      const silo = await verifiedSilo(request, 'relatório de uso');
      const { usage } = usageReportBodySchema.parse(request.body);
      const values = {
        emailsSent: usage.emails_sent,
        contactsTotal: usage.contacts_total,
        workspaces: usage.workspaces,
        members: usage.members,
        bounces: usage.bounces,
        complaints: usage.complaints,
        aiAssistantRequests: usage.ai_assistant_requests,
        mcpToolCalls: usage.mcp_tool_calls,
        receivedAt: deps.clock.now(),
      };
      await deps.db
        .insert(usageDaily)
        .values({ tenantId: silo.tenantId, date: usage.date, ...values })
        .onConflictDoUpdate({ target: [usageDaily.tenantId, usageDaily.date], set: values });
      await deps.ai?.checkSpike(silo.tenantId, usage.date);
      return { ok: true as const };
    });
    // Resumo de cobrança mostrado ao cliente no console (só leitura; sem dados de cartão).
    const billing = deps.billing;
    if (billing) {
      scope.post(masterInternalRoutes.billingSummary.path, async (request): Promise<BillingSummary> => {
        const silo = await verifiedSilo(request, 'resumo de cobrança');
        billingSummaryBodySchema.parse(request.body);
        const overview = await billing.overview(silo.tenantId);
        const visible = overview.payments.filter((p) => !p.deleted);
        const open = visible
          .filter((p) => OPEN_PAYMENT.has(p.status))
          .map((p) => p.dueDate)
          .sort();
        return {
          billing_mode: overview.tenant.billingMode,
          billing_cycle: overview.tenant.billingCycle,
          cycle_value_cents: overview.cycleValueCents,
          courtesy_ends_at: overview.tenant.courtesyEndsAt?.toISOString() ?? null,
          next_due_date: open[0] ?? null,
          payments: visible.slice(0, 12).map((p) => ({
            description: p.description,
            due_date: p.dueDate,
            value_cents: p.valueCents,
            status: p.status,
            paid_on: p.paidOn,
            invoice_url: p.invoiceUrl,
          })),
          invoices: overview.invoices.slice(0, 12).map((i) => ({
            number: i.number,
            status: i.status,
            value_cents: i.valueCents ?? 0,
            pdf_url: i.pdfUrl,
          })),
        };
      });
    }
    const mailer = deps.mailer;
    if (mailer) {
      const window = new SlidingWindow(deps.systemEmailsPer10Minutes ?? 200, 10 * 60_000);
      scope.post(masterInternalRoutes.systemEmail.path, async (request) => {
        const silo = await verifiedSilo(request, 'email de sistema');
        const body = systemEmailBodySchema.parse(request.body);
        if (!window.allow(silo.tenantId, deps.clock.now().getTime())) {
          throw problems.tooManyRequests('Muitos emails de sistema deste silo; tente de novo em alguns minutos.');
        }
        await mailer.send({ to: body.to, subject: body.subject, text: body.text, html: body.html });
        return { ok: true as const };
      });
    }

    // Domínios de envio: o master tem as credenciais da AWS e o registro global de domínios.
    const sending = deps.sending;
    if (sending) {
      scope.post(masterInternalRoutes.createSendingDomain.path, async (request) => {
        const silo = await verifiedSilo(request, 'domínio de envio');
        const { domain } = sendingDomainBodySchema.parse(request.body);
        return sending.createDomain(silo.tenantId, domain);
      });
      scope.post(masterInternalRoutes.sendingDomainStatus.path, async (request) => {
        const silo = await verifiedSilo(request, 'status de domínio');
        const { domain } = sendingDomainBodySchema.parse(request.body);
        return sending.domainStatus(silo.tenantId, domain);
      });
      scope.post(masterInternalRoutes.removeSendingDomain.path, async (request) => {
        const silo = await verifiedSilo(request, 'remoção de domínio');
        const { domain } = sendingDomainBodySchema.parse(request.body);
        await sending.removeDomain(silo.tenantId, domain);
        return { ok: true as const };
      });
    }
    const control = deps.silos;
    if (control) {
      scope.put(masterInternalRoutes.consoleDomain.path, async (request) => {
        const silo = await verifiedSilo(request, 'domínio do console');
        const { domain } = consoleDomainBodySchema.parse(request.body);
        await control.setConsoleDomain(silo.tenantId, domain);
        return { ok: true as const };
      });
    }
    done();
  });
}
