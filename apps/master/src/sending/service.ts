/**
 * Envio gerenciado no master (ADR-0009): registro global dos domínios de envio (um domínio pertence
 * a um só cliente), identidades no SES e pausa do envio de um cliente pela plataforma.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { SendingDomainResponse, SendingDomainStatus } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { sendingDomains, silos, tenantEvents, tenants, usageDaily } from '../db/schema.ts';
import type { AwsProvisioner } from '../provisioning/aws.ts';

export const sendingPauseSchema = z.object({ reason: z.string().trim().min(5).max(500) });

export type SendingDomainRow = typeof sendingDomains.$inferSelect;

export interface SendingOverview {
  paused: boolean;
  pausedAt: string | null;
  pauseReason: string | null;
  sesTenantName: string | null;
  region: string | null;
  domains: SendingDomainRow[];
  /** Volume e reputação dos últimos 30 dias, pelos relatórios diários do engine. */
  last30Days: { emailsSent: number; bounces: number; complaints: number };
}

export class SendingService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #aws: AwsProvisioner;

  constructor(deps: { db: Database; clock: Clock; aws: AwsProvisioner }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#aws = deps.aws;
  }

  async #tenant(tenantId: string) {
    const tenant = await this.#db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    if (!tenant) throw problems.notFound('Cliente não encontrado.');
    return tenant;
  }

  async #domainsOf(tenantId: string): Promise<string[]> {
    const rows = await this.#db
      .select({ domain: sendingDomains.domain })
      .from(sendingDomains)
      .where(eq(sendingDomains.tenantId, tenantId));
    return rows.map((row) => row.domain);
  }

  /** Reserva o domínio e cria (ou reaproveita) a identidade no SES. Idempotente para o mesmo cliente. */
  async createDomain(tenantId: string, domain: string): Promise<SendingDomainResponse> {
    const tenant = await this.#tenant(tenantId);
    const existing = await this.#db.query.sendingDomains.findFirst({ where: eq(sendingDomains.domain, domain) });
    if (existing && existing.tenantId !== tenantId) {
      throw problems.conflict('Este domínio já está cadastrado por outra conta da plataforma.');
    }
    if (!existing) {
      const inserted = await this.#db
        .insert(sendingDomains)
        .values({ id: uuidv7(), domain, tenantId, mailFromDomain: '' })
        .onConflictDoNothing()
        .returning({ tenantId: sendingDomains.tenantId });
      if (inserted.length === 0) {
        // Corrida com outro cliente: quem gravou primeiro fica com o domínio.
        const winner = await this.#db.query.sendingDomains.findFirst({ where: eq(sendingDomains.domain, domain) });
        if (winner?.tenantId !== tenantId) {
          throw problems.conflict('Este domínio já está cadastrado por outra conta da plataforma.');
        }
      }
    }
    const identity = await this.#aws.createDomainIdentity(tenant.slug, domain, await this.#domainsOf(tenantId));
    await this.#db
      .update(sendingDomains)
      .set({ mailFromDomain: identity.mailFromDomain })
      .where(eq(sendingDomains.domain, domain));
    return {
      domain: identity.domain,
      mail_from_domain: identity.mailFromDomain,
      region: identity.region,
      records: identity.records,
    };
  }

  async #owned(tenantId: string, domain: string): Promise<SendingDomainRow> {
    const row = await this.#db.query.sendingDomains.findFirst({
      where: and(eq(sendingDomains.domain, domain), eq(sendingDomains.tenantId, tenantId)),
    });
    if (!row) throw problems.notFound('Domínio não cadastrado nesta conta.');
    return row;
  }

  async domainStatus(tenantId: string, domain: string): Promise<SendingDomainStatus> {
    const row = await this.#owned(tenantId, domain);
    const status = await this.#aws.domainStatus(domain);
    const now = this.#clock.now();
    await this.#db
      .update(sendingDomains)
      .set({
        dkimStatus: status.dkimStatus,
        mailFromStatus: status.mailFromStatus,
        lastCheckedAt: now,
        verifiedAt: status.verifiedForSending ? (row.verifiedAt ?? now) : null,
      })
      .where(eq(sendingDomains.id, row.id));
    return {
      domain,
      verified_for_sending: status.verifiedForSending,
      dkim_status: status.dkimStatus,
      mail_from_status: status.mailFromStatus,
    };
  }

  async removeDomain(tenantId: string, domain: string): Promise<void> {
    const tenant = await this.#tenant(tenantId);
    const row = await this.#owned(tenantId, domain);
    const remaining = (await this.#domainsOf(tenantId)).filter((item) => item !== domain);
    await this.#aws.deleteDomainIdentity(tenant.slug, domain, remaining);
    await this.#db.delete(sendingDomains).where(eq(sendingDomains.id, row.id));
  }

  async overview(tenantId: string): Promise<SendingOverview> {
    await this.#tenant(tenantId);
    const silo = await this.#db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
    const domains = await this.#db
      .select()
      .from(sendingDomains)
      .where(eq(sendingDomains.tenantId, tenantId))
      .orderBy(asc(sendingDomains.domain));
    const since = new Date(this.#clock.now().getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    const [totals] = await this.#db
      .select({
        emailsSent: sql<number>`coalesce(sum(${usageDaily.emailsSent}), 0)::int`,
        bounces: sql<number>`coalesce(sum(${usageDaily.bounces}), 0)::int`,
        complaints: sql<number>`coalesce(sum(${usageDaily.complaints}), 0)::int`,
      })
      .from(usageDaily)
      .where(and(eq(usageDaily.tenantId, tenantId), gte(usageDaily.date, since)));
    return {
      paused: Boolean(silo?.sendingPausedAt),
      pausedAt: silo?.sendingPausedAt?.toISOString() ?? null,
      pauseReason: silo?.sendingPauseReason ?? null,
      sesTenantName: silo?.sesTenantName ?? null,
      region: silo?.sesRegion ?? null,
      domains,
      last30Days: totals ?? { emailsSent: 0, bounces: 0, complaints: 0 },
    };
  }

  /** Pausa (ou retoma) todo o envio do cliente: reputação em risco, abuso (seção 3.8). */
  async setPaused(actor: Actor, tenantId: string, paused: boolean, reason: string): Promise<SendingOverview> {
    const action = paused ? 'sending.pause' : 'sending.resume';
    await requirePermission(this.#db, actor, 'sending.manage', {
      action,
      targetType: 'tenant',
      targetId: tenantId,
      details: { reason },
    });
    const tenant = await this.#tenant(tenantId);
    const silo = await this.#db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
    if (!silo) throw problems.conflict('Este cliente ainda não tem silo.');
    await this.#aws.setSendingEnabled(tenant.slug, !paused);
    await this.#db
      .update(silos)
      .set(
        paused
          ? { sendingPausedAt: this.#clock.now(), sendingPauseReason: reason }
          : { sendingPausedAt: null, sendingPauseReason: null },
      )
      .where(eq(silos.tenantId, tenantId));
    await recordAudit(this.#db, actor, { action, targetType: 'tenant', targetId: tenantId, details: { reason } });
    await this.#db.insert(tenantEvents).values({
      id: uuidv7(),
      tenantId,
      kind: 'sending',
      actorUserId: actorUserId(actor),
      actorLabel: actor.label,
      reason,
      data: { paused },
    });
    return this.overview(tenantId);
  }
}
