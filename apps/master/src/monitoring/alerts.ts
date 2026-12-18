/**
 * Alertas do painel (seção 3.4). Cada alerta tem uma chave de deduplicação: enquanto um alerta
 * está aberto, a mesma condição só atualiza `last_seen_at` em vez de abrir outro.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { alerts } from '../db/schema.ts';

export type AlertRow = typeof alerts.$inferSelect;

export interface AlertInput {
  dedupeKey: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  tenantId?: string | null;
  serverId?: string | null;
}

export class AlertsService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async open(input: AlertInput): Promise<void> {
    const now = this.#clock.now();
    await this.#db
      .insert(alerts)
      .values({
        id: uuidv7(),
        dedupeKey: input.dedupeKey,
        kind: input.kind,
        severity: input.severity,
        message: input.message,
        tenantId: input.tenantId ?? null,
        serverId: input.serverId ?? null,
        openedAt: now,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: alerts.dedupeKey,
        targetWhere: sql`resolved_at is null`,
        set: { lastSeenAt: now, message: input.message, severity: input.severity },
      });
  }

  /** Fecha o alerta aberto com a chave, se houver (a condição voltou ao normal). */
  async resolveKey(dedupeKey: string): Promise<void> {
    await this.#db
      .update(alerts)
      .set({ resolvedAt: this.#clock.now() })
      .where(and(eq(alerts.dedupeKey, dedupeKey), isNull(alerts.resolvedAt)));
  }

  async resolveById(actor: Actor, id: string): Promise<void> {
    await requirePermission(this.#db, actor, 'alerts.resolve', {
      action: 'alerts.resolve',
      targetType: 'alert',
      targetId: id,
    });
    const updated = await this.#db
      .update(alerts)
      .set({ resolvedAt: this.#clock.now() })
      .where(and(eq(alerts.id, id), isNull(alerts.resolvedAt)))
      .returning({ id: alerts.id });
    if (updated.length === 0) throw problems.notFound('Alerta não encontrado ou já resolvido.');
    await recordAudit(this.#db, actor, { action: 'alerts.resolve', targetType: 'alert', targetId: id });
  }

  async list(options: { open: boolean; limit?: number }): Promise<AlertRow[]> {
    return this.#db
      .select()
      .from(alerts)
      .where(options.open ? isNull(alerts.resolvedAt) : undefined)
      .orderBy(desc(alerts.lastSeenAt))
      .limit(options.limit ?? 200);
  }
}
