/**
 * IA no master (seção 5.15 C): chave geral (desliga a IA em todos os silos), catálogo de provedores
 * do assistente com o modelo sugerido de cada um, bloqueio por cliente, uso diário por cliente e
 * alerta de consumo fora do padrão. A política chega ao engine junto com os limites do plano.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { AI_PROVIDER_IDS, type AiPolicy } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { actorUserId, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import {
  DEFAULT_AI_SETTINGS,
  platformSettings,
  tenantEvents,
  tenants,
  usageDaily,
  type AiPlatformSettings,
} from '../db/schema.ts';

/** Consumo do dia acima disto e de N vezes a média dos 7 dias anteriores abre um alerta. */
export const AI_SPIKE_MIN_CALLS = 500;
export const AI_SPIKE_FACTOR = 5;

export const aiSettingsSchema = z
  .object({
    enabled: z.boolean(),
    providers: z
      .array(
        z.object({
          id: z.enum(AI_PROVIDER_IDS),
          enabled: z.boolean(),
          suggested_model: z.string().trim().min(1).max(200).nullable(),
        }),
      )
      .min(1)
      .max(AI_PROVIDER_IDS.length),
  })
  .refine((value) => new Set(value.providers.map((p) => p.id)).size === value.providers.length, {
    error: 'Cada provedor aparece uma vez só.',
    path: ['providers'],
  });

export const tenantAiSchema = z.object({
  blocked: z.boolean(),
  reason: z.string().trim().min(3).max(500),
});

/** O que o engine recebe: a IA vale se o plano, a chave geral e o cliente permitem. */
export interface TenantAiPolicy {
  enabled: boolean;
  policy: AiPolicy;
}

export async function platformAi(db: Database): Promise<AiPlatformSettings> {
  const row = await db.query.platformSettings.findFirst({ where: eq(platformSettings.id, 1) });
  return row?.ai ?? DEFAULT_AI_SETTINGS;
}

export async function aiPolicyFor(db: Database, tenant: { aiBlocked: boolean }): Promise<TenantAiPolicy> {
  const ai = await platformAi(db);
  return { enabled: ai.enabled && !tenant.aiBlocked, policy: { providers: ai.providers } };
}

export interface AiControlDeps {
  db: Database;
  clock: Clock;
  /** Reaplica limites e política de IA no silo do cliente. */
  pushLimits: (tenantId: string) => Promise<void>;
  onPushError: (tenantId: string, error: unknown) => Promise<void>;
  openAlert: (input: {
    dedupeKey: string;
    kind: string;
    severity: 'info' | 'warning' | 'critical';
    message: string;
    tenantId: string;
  }) => Promise<void>;
}

export class AiControlService {
  readonly #deps: AiControlDeps;

  constructor(deps: AiControlDeps) {
    this.#deps = deps;
  }

  async settings(): Promise<AiPlatformSettings> {
    return platformAi(this.#deps.db);
  }

  async updateSettings(actor: Actor, input: AiPlatformSettings): Promise<AiPlatformSettings> {
    await requirePermission(this.#deps.db, actor, 'settings.write', { action: 'settings.ai' });
    await this.#deps.db
      .update(platformSettings)
      .set({ ai: input, updatedAt: this.#deps.clock.now() })
      .where(eq(platformSettings.id, 1));
    await recordAudit(this.#deps.db, actor, { action: 'settings.ai', details: { ...input } });
    const rows = await this.#deps.db
      .select({ id: tenants.id })
      .from(tenants)
      .where(inArray(tenants.status, ['active', 'suspended']));
    for (const row of rows) await this.#push(row.id);
    return input;
  }

  async #push(tenantId: string): Promise<void> {
    try {
      await this.#deps.pushLimits(tenantId);
    } catch (error) {
      await this.#deps.onPushError(tenantId, error);
    }
  }

  async setBlocked(actor: Actor, tenantId: string, input: z.infer<typeof tenantAiSchema>) {
    const action = input.blocked ? 'tenants.ai_block' : 'tenants.ai_unblock';
    await requirePermission(this.#deps.db, actor, 'tenants.write', {
      action,
      targetType: 'tenant',
      targetId: tenantId,
      details: { reason: input.reason },
    });
    const [row] = await this.#deps.db
      .update(tenants)
      .set({ aiBlocked: input.blocked, updatedAt: this.#deps.clock.now() })
      .where(eq(tenants.id, tenantId))
      .returning({ id: tenants.id });
    if (!row) throw problems.notFound('Cliente não encontrado.');
    await recordAudit(this.#deps.db, actor, {
      action,
      targetType: 'tenant',
      targetId: tenantId,
      details: { reason: input.reason },
    });
    await this.#deps.db.insert(tenantEvents).values({
      id: uuidv7(),
      tenantId,
      kind: 'ai',
      actorUserId: actorUserId(actor),
      actorLabel: actor.label,
      reason: input.reason,
      data: { blocked: input.blocked },
    });
    await this.#push(tenantId);
    return this.overview(tenantId);
  }

  /** Bloqueio e uso de IA dos últimos 30 dias de um cliente. */
  async overview(tenantId: string) {
    const tenant = await this.#deps.db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    if (!tenant) throw problems.notFound('Cliente não encontrado.');
    const since = new Date(this.#deps.clock.now().getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.#deps.db
      .select({
        date: usageDaily.date,
        assistant: usageDaily.aiAssistantRequests,
        mcp: usageDaily.mcpToolCalls,
      })
      .from(usageDaily)
      .where(and(eq(usageDaily.tenantId, tenantId), gte(usageDaily.date, since)))
      .orderBy(asc(usageDaily.date));
    const platform = await platformAi(this.#deps.db);
    return {
      blocked: tenant.aiBlocked,
      platform_enabled: platform.enabled,
      usage: rows.map((row) => ({ date: row.date, assistant_requests: row.assistant, mcp_tool_calls: row.mcp })),
      totals: {
        assistant_requests: rows.reduce((sum, row) => sum + row.assistant, 0),
        mcp_tool_calls: rows.reduce((sum, row) => sum + row.mcp, 0),
      },
    };
  }

  /**
   * Chamado a cada relatório de uso: consumo do dia muito acima do normal do cliente abre um
   * alerta (chave por cliente e dia), para o dono avaliar abuso ou automação descontrolada.
   */
  async checkSpike(tenantId: string, date: string): Promise<void> {
    const [today] = await this.#deps.db
      .select({ assistant: usageDaily.aiAssistantRequests, mcp: usageDaily.mcpToolCalls })
      .from(usageDaily)
      .where(and(eq(usageDaily.tenantId, tenantId), eq(usageDaily.date, date)));
    if (!today) return;
    const total = today.assistant + today.mcp;
    if (total < AI_SPIKE_MIN_CALLS) return;
    const start = new Date(`${date}T00:00:00Z`);
    const weekAgo = new Date(start.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
    const previous = await this.#deps.db
      .select({ assistant: usageDaily.aiAssistantRequests, mcp: usageDaily.mcpToolCalls })
      .from(usageDaily)
      .where(and(eq(usageDaily.tenantId, tenantId), gte(usageDaily.date, weekAgo), lt(usageDaily.date, date)));
    const average = previous.reduce((sum, row) => sum + row.assistant + row.mcp, 0) / 7;
    if (total < AI_SPIKE_FACTOR * average) return;
    await this.#deps.openAlert({
      dedupeKey: `ai_usage_spike:${tenantId}:${date}`,
      kind: 'ai_usage_spike',
      severity: 'warning',
      message: `Consumo de IA fora do padrão em ${date}: ${String(total)} chamadas (média de 7 dias: ${average.toFixed(0)}).`,
      tenantId,
    });
  }
}
