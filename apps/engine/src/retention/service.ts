/**
 * Retenção de dados por workspace (seção 5.13): apaga sozinho, no job diário, o que passou do prazo
 * escolhido pelo cliente: histórico de mensagens, linha do tempo dos contatos, eventos personalizados,
 * histórico de automações (jornadas encerradas), conversas do assistente de IA e contatos inativos.
 *
 * Regras que importam:
 * - o histórico de mensagens nunca passa do limite do plano (`message_retention_days`): vale o menor
 *   entre o plano e a escolha do workspace; mensagens ainda na fila nunca são apagadas;
 * - antes de apagar mensagens de uma campanha, o relatório dela é congelado;
 * - contato inativo = sem inscrição ativa ou pendente, sem jornada ativa, sem mensagem e sem evento
 *   no prazo, criado e alterado antes do prazo. Ao apagar, a memória de supressão fica (como na
 *   exclusão manual) e o webhook `contact.deleted` sai;
 * - tudo em lotes, para não segurar o banco.
 */
import type { Clock } from '@argos/shared/dates';
import { and, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import { systemActor, type Actor } from '../access/permissions.ts';
import type { BroadcastsService } from '../broadcasts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database } from '../db/client.ts';
import {
  aiConversations,
  broadcasts,
  contactEvents,
  contacts,
  customEvents,
  journeys,
  messages,
  subscriptions,
  workspaces,
} from '../db/schema.ts';
import type { UsageService } from '../usage/service.ts';
import { emitContactEvents } from '../webhooks/outbox.ts';

const BATCH = 2000;
const DAY_MS = 86_400_000;

const days = z.int().min(1).max(3650).nullable().optional();
export const retentionInputSchema = z.object({
  messages_days: days,
  contact_events_days: days,
  custom_events_days: days,
  journeys_days: days,
  ai_conversations_days: days,
  inactive_contacts_days: days,
});

type WorkspaceRow = typeof workspaces.$inferSelect;

export interface RetentionResult {
  messages: number;
  contactEvents: number;
  customEvents: number;
  journeys: number;
  aiConversations: number;
  inactiveContacts: number;
}

export interface RetentionDeps {
  db: Database;
  clock: Clock;
  usage: UsageService;
  suppressions: Suppressions;
  broadcasts: BroadcastsService;
}

export class RetentionService {
  readonly #deps: RetentionDeps;

  constructor(deps: RetentionDeps) {
    this.#deps = deps;
  }

  async #planMessageDays(): Promise<number | null> {
    const settings = await this.#deps.usage.settings();
    return settings?.limits.message_retention_days ?? null;
  }

  #serialize(row: WorkspaceRow, planDays: number | null) {
    return {
      messages_days: row.retentionMessagesDays,
      contact_events_days: row.retentionContactEventsDays,
      custom_events_days: row.retentionCustomEventsDays,
      journeys_days: row.retentionJourneysDays,
      ai_conversations_days: row.retentionAiConversationsDays,
      inactive_contacts_days: row.retentionInactiveContactsDays,
      /** Limite do plano para o histórico de mensagens (o menor dos dois vale). */
      plan_messages_days: planDays,
      effective_messages_days: effectiveDays(row.retentionMessagesDays, planDays),
    };
  }

  async get(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'settings.read');
    const row = await this.#deps.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    if (!row) throw new Error('workspace não encontrado');
    return this.#serialize(row, await this.#planMessageDays());
  }

  async update(actor: Actor, input: z.infer<typeof retentionInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'settings.write', {
      action: 'workspace.retention',
      details: input,
    });
    const set = {
      ...(input.messages_days !== undefined ? { retentionMessagesDays: input.messages_days } : {}),
      ...(input.contact_events_days !== undefined ? { retentionContactEventsDays: input.contact_events_days } : {}),
      ...(input.custom_events_days !== undefined ? { retentionCustomEventsDays: input.custom_events_days } : {}),
      ...(input.journeys_days !== undefined ? { retentionJourneysDays: input.journeys_days } : {}),
      ...(input.ai_conversations_days !== undefined
        ? { retentionAiConversationsDays: input.ai_conversations_days }
        : {}),
      ...(input.inactive_contacts_days !== undefined
        ? { retentionInactiveContactsDays: input.inactive_contacts_days }
        : {}),
    };
    const [row] = await this.#deps.db
      .update(workspaces)
      .set({ ...set, updatedAt: this.#deps.clock.now() })
      .where(eq(workspaces.id, workspaceId))
      .returning();
    if (!row) throw new Error('workspace não encontrado');
    await recordAudit(this.#deps.db, actor, { action: 'workspace.retention', details: input });
    return this.#serialize(row, await this.#planMessageDays());
  }

  /** Job diário: aplica a retenção de todos os workspaces. */
  async apply(): Promise<RetentionResult> {
    const now = this.#deps.clock.now();
    const planDays = await this.#planMessageDays();
    const total: RetentionResult = {
      messages: 0,
      contactEvents: 0,
      customEvents: 0,
      journeys: 0,
      aiConversations: 0,
      inactiveContacts: 0,
    };
    const all = await this.#deps.db.select().from(workspaces);
    for (const ws of all) {
      const cutoff = (value: number | null) => (value === null ? null : new Date(now.getTime() - value * DAY_MS));
      const result: RetentionResult = {
        messages: await this.#messages(ws.id, cutoff(effectiveDays(ws.retentionMessagesDays, planDays))),
        contactEvents: await this.#contactEvents(ws.id, cutoff(ws.retentionContactEventsDays)),
        customEvents: await this.#customEvents(ws.id, cutoff(ws.retentionCustomEventsDays)),
        journeys: await this.#journeys(ws.id, cutoff(ws.retentionJourneysDays)),
        aiConversations: await this.#aiConversations(ws.id, cutoff(ws.retentionAiConversationsDays)),
        inactiveContacts: await this.#inactiveContacts(ws.id, cutoff(ws.retentionInactiveContactsDays), now),
      };
      if (Object.values(result).some((n) => n > 0)) {
        await recordAudit(this.#deps.db, systemActor('retenção de dados', ws.id), {
          action: 'workspace.retention_applied',
          details: { ...result },
        });
      }
      for (const key of Object.keys(total) as (keyof RetentionResult)[]) total[key] += result[key];
    }
    return total;
  }

  /** Apaga em lotes: `pick` devolve até BATCH ids; repete até acabar. */
  async #inBatches(pick: () => Promise<string[]>, remove: (ids: string[]) => Promise<void>): Promise<number> {
    let removed = 0;
    for (;;) {
      const ids = await pick();
      if (ids.length === 0) return removed;
      await remove(ids);
      removed += ids.length;
      if (ids.length < BATCH) return removed;
    }
  }

  async #messages(workspaceId: string, cutoff: Date | null): Promise<number> {
    if (!cutoff) return 0;
    const { db } = this.#deps;
    const old = and(
      eq(messages.workspaceId, workspaceId),
      lt(messages.createdAt, cutoff),
      ne(messages.status, 'queued'),
    );
    const touched = await db
      .selectDistinct({ id: broadcasts.id })
      .from(messages)
      .innerJoin(broadcasts, eq(broadcasts.id, messages.broadcastId))
      .where(and(old, isNotNull(messages.broadcastId), isNull(broadcasts.reportSnapshot)));
    for (const broadcast of touched) await this.#deps.broadcasts.freezeReport(broadcast.id);
    return this.#inBatches(
      async () => (await db.select({ id: messages.id }).from(messages).where(old).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.delete(messages).where(inArray(messages.id, ids));
      },
    );
  }

  async #contactEvents(workspaceId: string, cutoff: Date | null): Promise<number> {
    if (!cutoff) return 0;
    const { db } = this.#deps;
    const old = and(eq(contactEvents.workspaceId, workspaceId), lt(contactEvents.occurredAt, cutoff));
    return this.#inBatches(
      async () =>
        (await db.select({ id: contactEvents.id }).from(contactEvents).where(old).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.delete(contactEvents).where(inArray(contactEvents.id, ids));
      },
    );
  }

  async #customEvents(workspaceId: string, cutoff: Date | null): Promise<number> {
    if (!cutoff) return 0;
    const { db } = this.#deps;
    const old = and(eq(customEvents.workspaceId, workspaceId), lt(customEvents.occurredAt, cutoff));
    return this.#inBatches(
      async () =>
        (await db.select({ id: customEvents.id }).from(customEvents).where(old).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.delete(customEvents).where(inArray(customEvents.id, ids));
      },
    );
  }

  /** Só jornadas encerradas (concluída, saiu, falhou); as ativas seguem. */
  async #journeys(workspaceId: string, cutoff: Date | null): Promise<number> {
    if (!cutoff) return 0;
    const { db } = this.#deps;
    const old = and(
      eq(journeys.workspaceId, workspaceId),
      ne(journeys.status, 'active'),
      lt(journeys.finishedAt, cutoff),
    );
    return this.#inBatches(
      async () => (await db.select({ id: journeys.id }).from(journeys).where(old).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.delete(journeys).where(inArray(journeys.id, ids));
      },
    );
  }

  async #aiConversations(workspaceId: string, cutoff: Date | null): Promise<number> {
    if (!cutoff) return 0;
    const { db } = this.#deps;
    const old = and(eq(aiConversations.workspaceId, workspaceId), lt(aiConversations.updatedAt, cutoff));
    return this.#inBatches(
      async () =>
        (await db.select({ id: aiConversations.id }).from(aiConversations).where(old).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.delete(aiConversations).where(inArray(aiConversations.id, ids));
      },
    );
  }

  async #inactiveContacts(workspaceId: string, cutoff: Date | null, now: Date): Promise<number> {
    if (!cutoff) return 0;
    const { db, suppressions } = this.#deps;
    const at = cutoff.toISOString();
    const inactive = and(
      eq(contacts.workspaceId, workspaceId),
      lt(contacts.createdAt, cutoff),
      lt(contacts.updatedAt, cutoff),
      sql`NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.contact_id = ${contacts.id} AND s.status IN ('active', 'pending'))`,
      sql`NOT EXISTS (SELECT 1 FROM journeys j WHERE j.contact_id = ${contacts.id} AND j.status = 'active')`,
      sql`NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = ${contacts.id} AND m.created_at >= ${at}::timestamptz)`,
      sql`NOT EXISTS (SELECT 1 FROM custom_events e WHERE e.contact_id = ${contacts.id} AND e.occurred_at >= ${at}::timestamptz)`,
    );
    return this.#inBatches(
      async () => (await db.select({ id: contacts.id }).from(contacts).where(inactive).limit(BATCH)).map((r) => r.id),
      async (ids) => {
        await db.transaction(async (tx) => {
          // A memória de supressão sobrevive à exclusão (seção 5.2), como na exclusão manual.
          const refused = await tx
            .select({ email: contacts.email, listId: subscriptions.listId, status: subscriptions.status })
            .from(subscriptions)
            .innerJoin(contacts, eq(contacts.id, subscriptions.contactId))
            .where(
              and(
                inArray(subscriptions.contactId, ids),
                inArray(subscriptions.status, ['unsubscribed', 'bounced', 'complained']),
              ),
            );
          for (const sub of refused) {
            if (sub.status === 'unsubscribed') {
              await suppressions.record(tx, workspaceId, sub.email, sub.listId, 'unsubscribed');
            } else {
              await suppressions.record(tx, workspaceId, sub.email, null, sub.status as 'bounced' | 'complained');
            }
          }
          await emitContactEvents(tx, workspaceId, 'contact.deleted', ids, now, { reason: 'retention' });
          await tx.delete(contacts).where(inArray(contacts.id, ids));
        });
      },
    );
  }
}

/** O menor entre a escolha do workspace e o limite do plano (nulo = sem prazo). */
export function effectiveDays(chosen: number | null, plan: number | null): number | null {
  if (chosen === null) return plan;
  if (plan === null) return chosen;
  return Math.min(chosen, plan);
}
