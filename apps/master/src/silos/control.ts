/**
 * Ações do master num silo já provisionado, pela API interna assinada (ADR-0005) e pelo orquestrador:
 * suspender/retomar (tela de bloqueio e 402 no engine), aplicar limites do plano, parar e subir o
 * engine. A suspensão é **sincronizada**: o estado desejado vem do tenant e o job de cobrança repete
 * a chamada até o engine confirmar (coluna `silos.engine_suspended`).
 */
import type { Clock } from '@argos/shared/dates';
import {
  callInternal,
  engineInternalRoutes,
  type AnnouncementsBody,
  type OpenInvoice,
  type SupportSessionResponse,
} from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import type { SecretBox } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { OrchestratorError } from '../orchestrator/types.ts';
import { plans, silos, tenants } from '../db/schema.ts';
import { aiPolicyFor } from '../ai/service.ts';
import { limitsBodyFor } from '../provisioning/service.ts';
import type { ServersService } from '../servers/service.ts';

type SiloRow = typeof silos.$inferSelect;
type TenantRow = typeof tenants.$inferSelect;

export interface SiloControlDeps {
  db: Database;
  clock: Clock;
  secretBox: SecretBox;
  servers: ServersService;
  fetch?: typeof fetch;
}

/** Estados em que o engine deve ficar bloqueado. */
export function shouldBeSuspended(status: TenantRow['status']): boolean {
  return status === 'suspended' || status === 'canceled';
}

export class SiloControl {
  readonly #deps: SiloControlDeps;

  constructor(deps: SiloControlDeps) {
    this.#deps = deps;
  }

  async #silo(tenantId: string): Promise<SiloRow | null> {
    return (await this.#deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) })) ?? null;
  }

  async #call(silo: SiloRow, route: keyof typeof engineInternalRoutes, body: unknown): Promise<unknown> {
    if (!silo.internalUrl) throw new Error('silo sem URL interna');
    const definition = engineInternalRoutes[route];
    return callInternal({
      baseUrl: silo.internalUrl,
      secret: this.#deps.secretBox.decrypt(silo.internalSecretEnc),
      method: definition.method,
      path: definition.path,
      body,
      response: definition.response,
      timeoutMs: 15_000,
      ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}),
    });
  }

  /**
   * Domínio próprio do console pedido pelo silo: confere o recurso do plano e se o domínio já é de
   * outro cliente, liga no orquestrador e grava no tenant.
   */
  async setConsoleDomain(tenantId: string, domain: string | null): Promise<void> {
    const { db } = this.#deps;
    const silo = await this.#silo(tenantId);
    const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    if (!silo || !tenant) throw problems.notFound('Silo não encontrado.');
    if (domain !== null) {
      const plan = tenant.planId ? await db.query.plans.findFirst({ where: eq(plans.id, tenant.planId) }) : null;
      if (!plan?.features.custom_console_domain) {
        throw problems.forbidden('custom_console_domain', 'O plano não inclui domínio próprio no console.');
      }
      const owner = await db.query.tenants.findFirst({ where: eq(tenants.customDomain, domain) });
      if (owner && owner.id !== tenantId) throw problems.conflict('Este domínio já está em uso por outra conta.');
    }
    const server = await this.#deps.servers.get(silo.serverId);
    await this.#deps.servers.orchestratorFor(server).setCustomDomain(silo.projectName, domain);
    await db
      .update(tenants)
      .set({ customDomain: domain, updatedAt: this.#deps.clock.now() })
      .where(eq(tenants.id, tenantId));
  }

  /**
   * Leva o engine ao estado que o tenant pede (bloqueado ou liberado). Sem silo, nada a fazer.
   * Devolve `true` se o engine já está no estado certo depois da chamada.
   */
  async syncSuspension(
    tenant: TenantRow,
    details: { reason: string; openInvoice?: OpenInvoice | null },
  ): Promise<boolean> {
    const silo = await this.#silo(tenant.id);
    if (!silo?.internalUrl) return true;
    const desired = shouldBeSuspended(tenant.status);
    if (!desired && silo.engineStoppedAt) await this.startEngine(tenant.id);
    if (silo.engineSuspended === desired) return true;
    if (desired) {
      await this.#call(silo, 'suspend', {
        level: 'billing',
        reason: details.reason,
        ...(details.openInvoice ? { open_invoice: details.openInvoice } : {}),
      });
    } else {
      await this.#call(silo, 'resume', { reason: details.reason });
    }
    await this.#deps.db.update(silos).set({ engineSuspended: desired }).where(eq(silos.tenantId, tenant.id));
    return true;
  }

  /** Reenvia a tela de bloqueio com a fatura em aberto atualizada (sem mudar o estado). */
  async refreshSuspension(tenantId: string, reason: string, openInvoice: OpenInvoice | null): Promise<void> {
    const silo = await this.#silo(tenantId);
    if (!silo?.internalUrl || !silo.engineSuspended) return;
    await this.#call(silo, 'suspend', {
      level: 'billing',
      reason,
      ...(openInvoice ? { open_invoice: openInvoice } : {}),
    });
  }

  /** Aplica os limites e recursos do plano atual do tenant no engine (troca de plano). */
  async pushLimits(tenantId: string): Promise<void> {
    const silo = await this.#silo(tenantId);
    if (!silo?.internalUrl) return;
    const [row] = await this.#deps.db
      .select({ plan: plans, aiBlocked: tenants.aiBlocked })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .where(eq(tenants.id, tenantId));
    if (!row) return;
    await this.#call(silo, 'limits', limitsBodyFor(row.plan, await aiPolicyFor(this.#deps.db, row)));
  }

  /** Link de uso único (15 min) para o suporte entrar no console do cliente (seção 3.5). */
  async supportSession(
    tenantId: string,
    input: { operator: { id: string; name: string; email: string }; reason: string },
  ): Promise<SupportSessionResponse> {
    const silo = await this.#silo(tenantId);
    if (!silo?.internalUrl || silo.engineStoppedAt) throw problems.conflict('O silo deste cliente não está no ar.');
    return (await this.#call(silo, 'supportSession', { ...input, ttl_seconds: 900 })) as SupportSessionResponse;
  }

  /** Substitui os comunicados do silo. Sem silo no ar, nada a fazer. */
  async pushAnnouncements(tenantId: string, body: AnnouncementsBody): Promise<boolean> {
    const silo = await this.#silo(tenantId);
    if (!silo?.internalUrl || silo.engineStoppedAt) return false;
    await this.#call(silo, 'announcements', body);
    return true;
  }

  /** "Forçar backup" (seção 3.2): executa agora o backup agendado do banco do silo. */
  async forceBackup(actor: Actor, tenantId: string): Promise<void> {
    await requirePermission(this.#deps.db, actor, 'tenants.write', {
      action: 'silos.backup',
      targetType: 'tenant',
      targetId: tenantId,
    });
    const silo = await this.#silo(tenantId);
    if (!silo) throw problems.notFound('Este cliente não tem silo.');
    const server = await this.#deps.servers.get(silo.serverId);
    try {
      await this.#deps.servers.orchestratorFor(server).runBackup(silo.projectName);
    } catch (error) {
      if (error instanceof OrchestratorError) throw problems.conflict(error.message);
      throw error;
    }
    await recordAudit(this.#deps.db, actor, { action: 'silos.backup', targetType: 'tenant', targetId: tenantId });
  }

  /** Para o engine (economia, seção 4.4). O banco e os backups ficam. */
  async stopEngine(tenantId: string): Promise<void> {
    const silo = await this.#silo(tenantId);
    if (!silo || silo.engineStoppedAt) return;
    const server = await this.#deps.servers.get(silo.serverId);
    await this.#deps.servers.orchestratorFor(server).stopEngine(silo.projectName);
    await this.#deps.db
      .update(silos)
      .set({ engineStoppedAt: this.#deps.clock.now() })
      .where(eq(silos.tenantId, tenantId));
  }

  async startEngine(tenantId: string): Promise<void> {
    const silo = await this.#silo(tenantId);
    if (!silo?.engineStoppedAt) return;
    const server = await this.#deps.servers.get(silo.serverId);
    await this.#deps.servers.orchestratorFor(server).startEngine(silo.projectName);
    await this.#deps.db.update(silos).set({ engineStoppedAt: null }).where(eq(silos.tenantId, tenantId));
  }
}
