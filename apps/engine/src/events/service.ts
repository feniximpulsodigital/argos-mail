/**
 * Eventos personalizados (seção 5.10): o sistema do cliente envia eventos em lote ("pedido_criado", com
 * propriedades e valor), criando o contato se ele não existir. Os eventos entram na linha do tempo, nos
 * segmentos e nas automações (gatilho por evento e meta). Um `id` informado pelo cliente torna o envio
 * idempotente: o mesmo id não grava duas vezes.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { HttpProblem } from '@argos/server-kit';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Signals } from '../automations/signals.ts';
import { emailInput } from '../contacts/service.ts';
import type { Database } from '../db/client.ts';
import { contactEvents, contacts, customEvents } from '../db/schema.ts';
import { EVENT_NAME } from '../segments/conditions.ts';
import type { UsageService } from '../usage/service.ts';

export const EVENT_BATCH_MAX = 500;
const MAX_PROPERTIES_BYTES = 16_384;
/** Eventos com data no futuro além disto são recusados (relógio errado do lado do cliente). */
const FUTURE_TOLERANCE_MS = 5 * 60_000;

const eventItemSchema = z
  .object({
    id: z.string().trim().min(1).max(200).optional(),
    name: z.string().regex(EVENT_NAME, 'Use letras, números, _ . : - (até 100 caracteres).'),
    email: emailInput.optional(),
    contact_id: z.uuid().optional(),
    properties: z
      .record(z.string(), z.unknown())
      .refine((p) => JSON.stringify(p).length <= MAX_PROPERTIES_BYTES, { error: 'Propriedades passam de 16 KB.' })
      .optional(),
    value_cents: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
    occurred_at: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .refine((e) => e.email !== undefined || e.contact_id !== undefined, {
    error: 'Informe o email ou o contact_id do contato.',
    path: ['email'],
  });

export const eventBatchSchema = z.object({ events: z.array(eventItemSchema).min(1).max(EVENT_BATCH_MAX) });

export type EventItemResult =
  | { index: number; status: 'accepted' | 'duplicate'; event_id: string; contact_id: string; contact_created: boolean }
  | { index: number; status: 'error'; error: string };

export interface EventsDeps {
  db: Database;
  clock: Clock;
  usage: UsageService;
  signals: Signals;
}

export class EventsService {
  readonly #deps: EventsDeps;

  constructor(deps: EventsDeps) {
    this.#deps = deps;
  }

  async ingest(actor: Actor, input: z.infer<typeof eventBatchSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'events.create',
      details: { size: input.events.length },
    });
    const { db, clock, usage, signals } = this.#deps;
    const now = clock.now();
    const results: EventItemResult[] = [];
    const fail = (index: number, error: string) => {
      results.push({ index, status: 'error', error });
    };

    await db.transaction(async (tx) => {
      // 1. Contatos: pelo id ou pelo email; os que faltam são criados (só pelo email).
      const ids = [...new Set(input.events.flatMap((e) => (e.contact_id ? [e.contact_id] : [])))];
      const emails = [...new Set(input.events.flatMap((e) => (!e.contact_id && e.email ? [e.email] : [])))];
      const byId = new Map<string, string>();
      const byEmail = new Map<string, string>();
      if (ids.length > 0) {
        const found = await tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.id, ids)));
        for (const c of found) byId.set(c.id, c.id);
      }
      if (emails.length > 0) {
        const found = await tx
          .select({ id: contacts.id, email: contacts.email })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.email, emails)));
        for (const c of found) byEmail.set(c.email, c.id);
      }
      const missing = emails.filter((email) => !byEmail.has(email));
      const created = new Set<string>();
      let creationError: string | null = null;
      if (missing.length > 0) {
        try {
          await usage.ensureCapacity('contacts', missing.length, tx);
          const inserted = await tx
            .insert(contacts)
            .values(missing.map((email) => ({ id: uuidv7(), workspaceId, email, createdAt: now, updatedAt: now })))
            .onConflictDoNothing()
            .returning({ id: contacts.id, email: contacts.email });
          for (const c of inserted) {
            byEmail.set(c.email, c.id);
            created.add(c.id);
          }
          if (inserted.length > 0) {
            await tx.insert(contactEvents).values(
              inserted.map((c) => ({
                id: uuidv7(),
                workspaceId,
                contactId: c.id,
                kind: 'contact.created',
                data: { by: 'event' },
                occurredAt: now,
              })),
            );
          }
        } catch (error) {
          if (!(error instanceof HttpProblem)) throw error;
          creationError = error.problem.detail ?? error.problem.title;
        }
      }

      // 2. Eventos.
      const rows: (typeof customEvents.$inferInsert & { index: number })[] = [];
      input.events.forEach((event, index) => {
        const contactId = event.contact_id
          ? byId.get(event.contact_id)
          : event.email
            ? byEmail.get(event.email)
            : undefined;
        if (!contactId) {
          fail(
            index,
            event.contact_id ? 'Contato não encontrado.' : (creationError ?? 'Não foi possível criar o contato.'),
          );
          return;
        }
        const occurredAt = event.occurred_at ? new Date(event.occurred_at) : now;
        if (occurredAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
          fail(index, 'A data do evento está no futuro.');
          return;
        }
        rows.push({
          index,
          id: uuidv7(),
          workspaceId,
          contactId,
          name: event.name,
          properties: event.properties ?? {},
          valueCents: event.value_cents ?? null,
          externalId: event.id ?? null,
          occurredAt,
          receivedAt: now,
        });
      });
      // O mesmo id duas vezes no lote: vale o primeiro.
      const seen = new Set<string>();
      const unique = rows.filter((row) => {
        if (!row.externalId) return true;
        if (seen.has(row.externalId)) {
          results.push({
            index: row.index,
            status: 'duplicate',
            event_id: '',
            contact_id: row.contactId,
            contact_created: false,
          });
          return false;
        }
        seen.add(row.externalId);
        return true;
      });
      const inserted =
        unique.length > 0
          ? await tx
              .insert(customEvents)
              .values(unique.map(({ index: _index, ...row }) => row))
              .onConflictDoNothing()
              .returning({ id: customEvents.id })
          : [];
      const insertedIds = new Set(inserted.map((r) => r.id));
      const duplicates = unique.filter((row) => !insertedIds.has(row.id));
      if (duplicates.length > 0) {
        const existing = await tx
          .select({ id: customEvents.id, externalId: customEvents.externalId })
          .from(customEvents)
          .where(
            and(
              eq(customEvents.workspaceId, workspaceId),
              inArray(
                customEvents.externalId,
                duplicates.map((d) => d.externalId ?? ''),
              ),
            ),
          );
        const idOf = new Map(existing.map((e) => [e.externalId, e.id]));
        for (const row of duplicates) {
          results.push({
            index: row.index,
            status: 'duplicate',
            event_id: idOf.get(row.externalId ?? null) ?? '',
            contact_id: row.contactId,
            contact_created: false,
          });
        }
      }
      const accepted = unique.filter((row) => insertedIds.has(row.id));
      for (const row of accepted) {
        results.push({
          index: row.index,
          status: 'accepted',
          event_id: row.id,
          contact_id: row.contactId,
          contact_created: created.has(row.contactId),
        });
      }
      if (accepted.length > 0) {
        await tx.insert(contactEvents).values(
          accepted.map((row) => ({
            id: uuidv7(),
            workspaceId,
            contactId: row.contactId,
            kind: 'event',
            data: {
              event_id: row.id,
              name: row.name,
              properties: row.properties,
              ...(row.valueCents !== null && row.valueCents !== undefined ? { value_cents: row.valueCents } : {}),
            },
            occurredAt: row.occurredAt,
          })),
        );
        await signals.eventsReceived(
          tx,
          workspaceId,
          accepted.map((row) => ({
            id: row.id,
            contactId: row.contactId,
            name: row.name,
            properties: row.properties ?? {},
          })),
        );
      } else if (created.size > 0) {
        await signals.contactsChanged(tx, workspaceId);
      }
      await recordAudit(tx, actor, {
        action: 'events.create',
        details: { accepted: accepted.length, contacts_created: created.size },
      });
    });
    if (results.some((r) => r.status === 'accepted' && r.contact_created)) {
      void usage.checkSoftLimits().catch(() => undefined);
    }
    results.sort((a, b) => a.index - b.index);
    const total = (status: EventItemResult['status']) => results.filter((r) => r.status === status).length;
    return {
      accepted: total('accepted'),
      duplicates: total('duplicate'),
      errors: total('error'),
      results,
    };
  }

  /** Nomes de eventos já recebidos (autocompletar no construtor de segmentos e automações). */
  async names(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const rows = await this.#deps.db
      .select({
        name: customEvents.name,
        count: sql<number>`count(*)::int`,
        lastSeenAt: sql<Date>`max(${customEvents.occurredAt})`,
      })
      .from(customEvents)
      .where(eq(customEvents.workspaceId, workspaceId))
      .groupBy(customEvents.name)
      .orderBy(desc(sql`max(${customEvents.occurredAt})`))
      .limit(200);
    return {
      data: rows.map((r) => ({
        name: r.name,
        count: r.count,
        last_seen_at: new Date(r.lastSeenAt).toISOString(),
      })),
    };
  }
}
