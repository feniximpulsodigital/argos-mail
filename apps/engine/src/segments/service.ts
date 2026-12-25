/**
 * Segmentos (seção 5.4): a definição é uma árvore de condições; o resultado fica materializado em
 * `segment_members` e é recalculado em segundo plano quando os contatos mudam (marcação `dirty`) e
 * todo dia para as condições relativas à data. A contagem ao vivo do construtor roda a mesma
 * consulta sem gravar nada.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, asc, count, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Signals } from '../automations/signals.ts';
import type { FieldsService } from '../contacts/fields.ts';
import { serializeContact } from '../contacts/service.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { automations, broadcasts, contacts, lists, segmentMembers, segments } from '../db/schema.ts';
import { QUEUES, type JobQueue } from '../jobs/queue.ts';
import {
  compileCondition,
  conditionSchema,
  referencesOf,
  usesRelativeDates,
  validateCondition,
  type ConditionNode,
} from './conditions.ts';

export const segmentInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  definition: conditionSchema,
});
export const segmentUpdateSchema = segmentInputSchema.partial();
export const segmentPreviewSchema = z.object({ definition: conditionSchema });
export const segmentMembersQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type SegmentRow = typeof segments.$inferSelect;

export function serializeSegment(row: SegmentRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    definition: row.definition,
    status: row.status,
    contacts_count: row.contactsCount,
    relative_dates: row.relativeDates,
    computed_at: row.computedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export interface SegmentsDeps {
  db: Database;
  clock: Clock;
  fields: FieldsService;
  queue: JobQueue;
  signals: Signals;
}

/** Tempo máximo da contagem ao vivo (o construtor chama a cada mudança). */
const PREVIEW_TIMEOUT_MS = 5000;

export class SegmentsService {
  readonly #deps: SegmentsDeps;

  constructor(deps: SegmentsDeps) {
    this.#deps = deps;
  }

  async #find(workspaceId: string, id: string, executor: DbExecutor = this.#deps.db): Promise<SegmentRow> {
    const [row] = await executor
      .select()
      .from(segments)
      .where(and(eq(segments.id, id), eq(segments.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Segmento não encontrado.');
    return row;
  }

  /** Confere campos, listas e campanhas citados; 422 com a lista de problemas. */
  async validate(workspaceId: string, definition: ConditionNode, path = 'definition'): Promise<void> {
    const issues = validateCondition(definition, await this.#deps.fields.definitions(workspaceId));
    const refs = referencesOf(definition);
    if (refs.listIds.length > 0) {
      const found = await this.#deps.db
        .select({ id: lists.id })
        .from(lists)
        .where(and(eq(lists.workspaceId, workspaceId), inArray(lists.id, refs.listIds)));
      const known = new Set(found.map((l) => l.id));
      for (const id of refs.listIds) if (!known.has(id)) issues.push(`A lista ${id} não existe neste workspace.`);
    }
    if (refs.broadcastIds.length > 0) {
      const found = await this.#deps.db
        .select({ id: broadcasts.id })
        .from(broadcasts)
        .where(and(eq(broadcasts.workspaceId, workspaceId), inArray(broadcasts.id, refs.broadcastIds)));
      const known = new Set(found.map((b) => b.id));
      for (const id of refs.broadcastIds)
        if (!known.has(id)) issues.push(`A campanha ${id} não existe neste workspace.`);
    }
    if (issues.length > 0) {
      throw problems.unprocessable(
        issues.join(' '),
        issues.map((message) => ({ path, message })),
      );
    }
  }

  /** `WHERE` da definição sobre `contacts c` (com o workspace). */
  async where(workspaceId: string, definition: ConditionNode) {
    const customTypes = await this.#deps.fields.definitions(workspaceId);
    return sql`c.workspace_id = ${workspaceId}::uuid AND (${compileCondition(definition, {
      now: this.#deps.clock.now(),
      customTypes,
    })})`;
  }

  /** Quais destes contatos atendem à condição agora (passos de condição e filtro das automações). */
  async matching(
    executor: DbExecutor,
    workspaceId: string,
    contactIds: readonly string[],
    definition: ConditionNode,
  ): Promise<Set<string>> {
    if (contactIds.length === 0) return new Set();
    const where = await this.where(workspaceId, definition);
    const result = await executor.execute<{ id: string }>(
      sql`SELECT c.id FROM contacts c WHERE c.id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(contactIds)}::jsonb))::uuid) AND ${where}`,
    );
    return new Set(result.rows.map((r) => r.id));
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const rows = await this.#deps.db
      .select()
      .from(segments)
      .where(eq(segments.workspaceId, workspaceId))
      .orderBy(asc(segments.name));
    return { data: rows.map(serializeSegment) };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    return serializeSegment(await this.#find(workspaceId, id));
  }

  async create(actor: Actor, input: z.infer<typeof segmentInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', { action: 'segments.create' });
    await this.validate(workspaceId, input.definition);
    const now = this.#deps.clock.now();
    const id = uuidv7();
    await this.#deps.db.transaction(async (tx) => {
      await tx.insert(segments).values({
        id,
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        definition: input.definition,
        relativeDates: usesRelativeDates(input.definition),
        status: 'building',
        dirty: true,
        createdAt: now,
        updatedAt: now,
      });
      await recordAudit(tx, actor, { action: 'segments.create', targetType: 'segment', targetId: id });
    });
    await this.#kick(id);
    return serializeSegment(await this.#find(workspaceId, id));
  }

  async update(actor: Actor, id: string, input: z.infer<typeof segmentUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'segments.update',
      targetType: 'segment',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    if (input.definition) await this.validate(workspaceId, input.definition);
    await this.#deps.db.transaction(async (tx) => {
      await tx
        .update(segments)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.definition
            ? {
                definition: input.definition,
                relativeDates: usesRelativeDates(input.definition),
                status: 'building' as const,
                dirty: true,
              }
            : {}),
          updatedAt: this.#deps.clock.now(),
        })
        .where(eq(segments.id, id));
      await recordAudit(tx, actor, {
        action: 'segments.update',
        targetType: 'segment',
        targetId: id,
        details: { fields: Object.keys(input) },
      });
    });
    if (input.definition) await this.#kick(id);
    return serializeSegment(await this.#find(workspaceId, id));
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'segments.delete',
      targetType: 'segment',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    const [usedByBroadcast] = await this.#deps.db
      .select({ id: broadcasts.id })
      .from(broadcasts)
      .where(eq(broadcasts.segmentId, id))
      .limit(1);
    const [usedByAutomation] = await this.#deps.db
      .select({ id: automations.id })
      .from(automations)
      .where(and(eq(automations.workspaceId, workspaceId), sql`${automations.trigger}->>'segment_id' = ${id}`))
      .limit(1);
    if (usedByBroadcast || usedByAutomation) {
      throw problems.conflict('Este segmento é usado por uma campanha ou automação. Troque o filtro antes de excluir.');
    }
    await this.#deps.db.transaction(async (tx) => {
      await tx.delete(segments).where(eq(segments.id, id));
      await recordAudit(tx, actor, { action: 'segments.delete', targetType: 'segment', targetId: id });
    });
  }

  /** Contagem ao vivo e uma amostra, sem gravar nada (o construtor chama enquanto o cliente edita). */
  async preview(actor: Actor, definition: ConditionNode) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    await this.validate(workspaceId, definition);
    const where = await this.where(workspaceId, definition);
    return this.#deps.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${String(PREVIEW_TIMEOUT_MS)}`));
      const counted = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM contacts c WHERE ${where}`);
      const sample = await tx.execute<{ id: string }>(
        sql`SELECT c.id FROM contacts c WHERE ${where} ORDER BY c.id DESC LIMIT 10`,
      );
      const ids = sample.rows.map((r) => r.id);
      const rows = ids.length > 0 ? await tx.select().from(contacts).where(inArray(contacts.id, ids)) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      return {
        count: counted.rows[0]?.n ?? 0,
        sample: ids.flatMap((contactId) => {
          const row = byId.get(contactId);
          return row ? [serializeContact(row)] : [];
        }),
      };
    });
  }

  async members(actor: Actor, id: string, query: z.infer<typeof segmentMembersQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    await this.#find(workspaceId, id);
    const rows = await this.#deps.db
      .select({ contact: contacts, addedAt: segmentMembers.addedAt })
      .from(segmentMembers)
      .innerJoin(contacts, eq(contacts.id, segmentMembers.contactId))
      .where(and(eq(segmentMembers.segmentId, id), ...(query.cursor ? [gt(contacts.id, query.cursor)] : [])))
      .orderBy(asc(contacts.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((r) => ({ ...serializeContact(r.contact), added_at: r.addedAt.toISOString() })),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.contact.id ?? null) : null,
    };
  }

  // --- Cálculo ------------------------------------------------------------------------------

  async #kick(id: string): Promise<void> {
    await this.#deps.queue.send(QUEUES.segmentRefresh, { segment_id: id });
  }

  /** Marca os segmentos do workspace para recálculo (barato: só muda quem ainda não estava marcado). */
  async markDirty(executor: DbExecutor, workspaceId: string): Promise<void> {
    await executor
      .update(segments)
      .set({ dirty: true })
      .where(and(eq(segments.workspaceId, workspaceId), eq(segments.dirty, false)));
  }

  /**
   * Recalcula um segmento: entra quem passou a atender, sai quem deixou de atender. Quem entrou dispara
   * as automações com gatilho "entrou no segmento".
   */
  async compute(id: string): Promise<{ added: number; removed: number } | null> {
    const { db, clock, signals } = this.#deps;
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(segments).where(eq(segments.id, id)).for('update', { skipLocked: true });
      if (!row) return null;
      // Limpa a marcação antes de calcular: uma mudança durante o cálculo marca de novo.
      await tx.update(segments).set({ dirty: false }).where(eq(segments.id, id));
      const where = await this.where(row.workspaceId, row.definition);
      const now = clock.now();
      const removed = await tx.execute(
        sql`DELETE FROM segment_members m WHERE m.segment_id = ${id}::uuid AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = m.contact_id AND ${where})`,
      );
      const added = await tx.execute<{ contact_id: string }>(
        sql`INSERT INTO segment_members (segment_id, contact_id, added_at) SELECT ${id}::uuid, c.id, ${now.toISOString()}::timestamptz FROM contacts c WHERE ${where} ON CONFLICT DO NOTHING RETURNING contact_id`,
      );
      const [total] = await tx.select({ n: count() }).from(segmentMembers).where(eq(segmentMembers.segmentId, id));
      await tx
        .update(segments)
        .set({ status: 'ready', contactsCount: total?.n ?? 0, computedAt: now })
        .where(eq(segments.id, id));
      await signals.segmentEntered(
        tx,
        row.workspaceId,
        id,
        added.rows.map((r) => r.contact_id),
      );
      return { added: added.rows.length, removed: removed.rowCount ?? 0 };
    });
  }

  /** Recalcula os segmentos marcados (agendador, a cada minuto). */
  async refreshDirty(limit = 20): Promise<number> {
    const rows = await this.#deps.db
      .select({ id: segments.id })
      .from(segments)
      .where(eq(segments.dirty, true))
      .orderBy(asc(segments.updatedAt))
      .limit(limit);
    for (const row of rows) await this.compute(row.id);
    return rows.length;
  }

  /** Todo dia: as condições relativas à data mudam sozinhas com o tempo. */
  async markRelativeDirty(): Promise<number> {
    const result = await this.#deps.db
      .update(segments)
      .set({ dirty: true })
      .where(and(eq(segments.relativeDates, true), eq(segments.dirty, false)))
      .returning({ id: segments.id });
    return result.length;
  }
}
