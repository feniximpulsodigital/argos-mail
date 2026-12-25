/**
 * Contatos (seção 5.2): cadastro único por email no workspace, campos personalizados, consentimento
 * de rastreamento com data e origem, linha do tempo, exportação e exclusão (LGPD). A exclusão apaga
 * o contato, mas a memória de supressão (HMAC do email) fica: uma reimportação volta descadastrada.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { HttpProblem, problems } from '@argos/server-kit';
import { and, asc, desc, eq, ilike, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Signals } from '../automations/signals.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { consentRecords, contactEvents, contacts, lists, subscriptions, type ContactAddress } from '../db/schema.ts';
import type { UsageService } from '../usage/service.ts';
import { validateCustom, type FieldsService } from './fields.ts';
import type { Suppressions } from './suppression.ts';
import { emitContactEvents } from '../webhooks/outbox.ts';

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Texto opcional da API: vazio vira nulo (apaga o campo). */
export function blankToNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === '' ? null : value;
}

/** Email vindo de fora: tira espaços e passa para minúsculas antes de validar. */
export const emailInput = z.string().trim().toLowerCase().max(254).pipe(z.email());

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const addressSchema = z
  .object({
    street: z.string().trim().max(200).optional(),
    number: z.string().trim().max(20).optional(),
    complement: z.string().trim().max(100).optional(),
    district: z.string().trim().max(100).optional(),
    city: z.string().trim().max(100).optional(),
    state: z.string().trim().max(50).optional(),
    postal_code: z.string().trim().max(20).optional(),
    country: z.string().trim().max(60).optional(),
  })
  .strict();

const contactFields = {
  external_id: optionalText(200),
  first_name: optionalText(120),
  last_name: optionalText(120),
  phone: optionalText(40),
  address: addressSchema.nullable().optional(),
  language: optionalText(20),
  timezone: optionalText(60),
  custom: z.record(z.string(), z.unknown()).optional(),
  track_opens: z.boolean().nullable().optional(),
  track_clicks: z.boolean().nullable().optional(),
};

export const contactInputSchema = z.object({ email: emailInput, ...contactFields });
export const contactUpdateSchema = z.object({ email: emailInput.optional(), ...contactFields });
export type ContactInput = z.infer<typeof contactInputSchema>;
export type ContactUpdate = z.infer<typeof contactUpdateSchema>;

/** Lote pela API: até 1000 contatos por chamada; cada item tem o próprio resultado. */
export const CONTACT_BATCH_MAX = 1000;
export const contactBatchSchema = z.object({
  contacts: z.array(contactInputSchema).min(1).max(CONTACT_BATCH_MAX),
  update_existing: z.boolean().default(true),
});

export type BatchItemResult =
  | { index: number; email: string; status: 'created' | 'updated' | 'skipped'; id: string }
  | { index: number; email: string; status: 'error'; error: string };

export const contactQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(200).optional(),
  list_id: z.uuid().optional(),
});

export type ContactRow = typeof contacts.$inferSelect;

export function serializeContact(row: ContactRow) {
  return {
    id: row.id,
    email: row.email,
    external_id: row.externalId,
    first_name: row.firstName,
    last_name: row.lastName,
    phone: row.phone,
    address: row.address,
    language: row.language,
    timezone: row.timezone,
    custom: row.custom,
    tracking: {
      opens: row.trackOpens,
      clicks: row.trackClicks,
      consent_at: row.trackingConsentAt?.toISOString() ?? null,
      consent_source: row.trackingConsentSource,
    },
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** Evento da linha do tempo do contato. */
export async function addContactEvent(
  db: DbExecutor,
  workspaceId: string,
  contactId: string,
  kind: string,
  data: Record<string, unknown> | null = null,
  at?: Date,
): Promise<void> {
  await db.insert(contactEvents).values({
    id: uuidv7(),
    workspaceId,
    contactId,
    kind,
    data,
    ...(at ? { occurredAt: at } : {}),
  });
}

export interface ContactsDeps {
  db: Database;
  clock: Clock;
  usage: UsageService;
  fields: FieldsService;
  suppressions: Suppressions;
  signals: Signals;
}

/** Campos que mudaram de valor (gatilho "campo mudou"): padrão pelo nome da API, personalizados como `custom.<chave>`. */
export function changedFields(before: ContactRow, after: ContactRow): string[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const pairs: [string, unknown, unknown][] = [
    ['email', before.email, after.email],
    ['external_id', before.externalId, after.externalId],
    ['first_name', before.firstName, after.firstName],
    ['last_name', before.lastName, after.lastName],
    ['phone', before.phone, after.phone],
    ['address', before.address, after.address],
    ['language', before.language, after.language],
    ['timezone', before.timezone, after.timezone],
  ];
  const changed = pairs.filter(([, a, b]) => !same(a, b)).map(([name]) => name);
  for (const key of new Set([...Object.keys(before.custom), ...Object.keys(after.custom)])) {
    if (!same(before.custom[key], after.custom[key])) changed.push(`custom.${key}`);
  }
  return changed;
}

/** Colunas do contato a partir da entrada da API (só o que veio). */
function columnsFrom(input: ContactUpdate, custom: Record<string, unknown> | undefined) {
  return {
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.external_id !== undefined ? { externalId: blankToNull(input.external_id) } : {}),
    ...(input.first_name !== undefined ? { firstName: blankToNull(input.first_name) } : {}),
    ...(input.last_name !== undefined ? { lastName: blankToNull(input.last_name) } : {}),
    ...(input.phone !== undefined ? { phone: blankToNull(input.phone) } : {}),
    ...(input.address !== undefined ? { address: (input.address ?? null) as ContactAddress | null } : {}),
    ...(input.language !== undefined ? { language: blankToNull(input.language) } : {}),
    ...(input.timezone !== undefined ? { timezone: blankToNull(input.timezone) } : {}),
    ...(custom !== undefined ? { custom } : {}),
  };
}

export class ContactsService {
  readonly #deps: ContactsDeps;

  constructor(deps: ContactsDeps) {
    this.#deps = deps;
  }

  async #custom(workspaceId: string, input: Record<string, unknown> | undefined, base: Record<string, unknown> = {}) {
    if (input === undefined) return undefined;
    const { values, errors } = validateCustom(await this.#deps.fields.definitions(workspaceId), input);
    if (errors.length > 0) {
      throw problems.unprocessable(
        errors.join('; '),
        errors.map((message) => ({ path: 'custom', message })),
      );
    }
    // Valor nulo apaga o campo.
    return Object.fromEntries(Object.entries({ ...base, ...values }).filter(([, value]) => value !== null));
  }

  async #find(workspaceId: string, id: string, executor: DbExecutor = this.#deps.db): Promise<ContactRow> {
    const [row] = await executor
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Contato não encontrado.');
    return row;
  }

  async findByEmail(workspaceId: string, email: string, executor: DbExecutor = this.#deps.db) {
    const [row] = await executor
      .select()
      .from(contacts)
      .where(and(eq(contacts.workspaceId, workspaceId), eq(contacts.email, normalizeEmail(email))));
    return row ?? null;
  }

  async list(actor: Actor, query: z.infer<typeof contactQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const filters: SQL[] = [eq(contacts.workspaceId, workspaceId)];
    if (query.cursor) filters.push(lt(contacts.id, query.cursor));
    if (query.q) {
      const like = `%${query.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const match = or(ilike(contacts.email, like), ilike(contacts.firstName, like), ilike(contacts.lastName, like));
      if (match) filters.push(match);
    }
    if (query.list_id) {
      filters.push(
        inArray(
          contacts.id,
          this.#deps.db
            .select({ id: subscriptions.contactId })
            .from(subscriptions)
            .where(and(eq(subscriptions.listId, query.list_id), eq(subscriptions.workspaceId, workspaceId))),
        ),
      );
    }
    const rows = await this.#deps.db
      .select()
      .from(contacts)
      .where(and(...filters))
      .orderBy(desc(contacts.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(serializeContact),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const row = await this.#find(workspaceId, id);
    const subs = await this.#deps.db
      .select({
        listId: subscriptions.listId,
        name: lists.name,
        status: subscriptions.status,
        updatedAt: subscriptions.updatedAt,
      })
      .from(subscriptions)
      .innerJoin(lists, eq(lists.id, subscriptions.listId))
      .where(eq(subscriptions.contactId, id))
      .orderBy(asc(lists.name));
    return {
      ...serializeContact(row),
      subscriptions: subs.map((s) => ({
        list_id: s.listId,
        list_name: s.name,
        status: s.status,
        updated_at: s.updatedAt.toISOString(),
      })),
    };
  }

  async create(actor: Actor, input: ContactInput) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', { action: 'contacts.create' });
    const custom = (await this.#custom(workspaceId, input.custom)) ?? {};
    const row = await this.#deps.db.transaction(async (tx) => {
      await this.#deps.usage.ensureCapacity('contacts', 1, tx);
      const now = this.#deps.clock.now();
      const [created] = await tx
        .insert(contacts)
        .values({
          id: uuidv7(),
          workspaceId,
          email: input.email,
          ...columnsFrom(input, custom),
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!created) throw problems.conflict('Já existe um contato com este email no workspace.');
      await this.#applyTracking(tx, actor, created, input, 'api');
      await addContactEvent(tx, workspaceId, created.id, 'contact.created', { by: actor.kind });
      await emitContactEvents(tx, workspaceId, 'contact.created', [created.id], now);
      await this.#deps.signals.contactsChanged(tx, workspaceId);
      await recordAudit(tx, actor, { action: 'contacts.create', targetType: 'contact', targetId: created.id });
      return created;
    });
    void this.#deps.usage.checkSoftLimits().catch(() => undefined);
    return serializeContact(await this.#find(workspaceId, row.id));
  }

  /**
   * Cria ou atualiza vários contatos (as mesmas regras de `create` e `update`, item a item). Um item com
   * erro (campo inválido, limite do plano) não interrompe os outros.
   */
  async upsertBatch(actor: Actor, input: z.infer<typeof contactBatchSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'contacts.batch',
      details: { size: input.contacts.length },
    });
    const results: BatchItemResult[] = [];
    for (const [index, item] of input.contacts.entries()) {
      try {
        const existing = await this.findByEmail(workspaceId, item.email);
        if (existing && !input.update_existing) {
          results.push({ index, email: item.email, status: 'skipped', id: existing.id });
        } else if (existing) {
          const { email: _email, ...changes } = item;
          await this.update(actor, existing.id, changes);
          results.push({ index, email: item.email, status: 'updated', id: existing.id });
        } else {
          const created = await this.create(actor, item);
          results.push({ index, email: item.email, status: 'created', id: created.id });
        }
      } catch (error) {
        if (!(error instanceof HttpProblem)) throw error;
        results.push({
          index,
          email: item.email,
          status: 'error',
          error: error.problem.detail ?? error.problem.title,
        });
      }
    }
    const total = (status: BatchItemResult['status']) => results.filter((r) => r.status === status).length;
    return {
      created: total('created'),
      updated: total('updated'),
      skipped: total('skipped'),
      errors: total('error'),
      results,
    };
  }

  async update(actor: Actor, id: string, input: ContactUpdate) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'contacts.update',
      targetType: 'contact',
      targetId: id,
    });
    const current = await this.#find(workspaceId, id);
    const custom = await this.#custom(workspaceId, input.custom, current.custom);
    await this.#deps.db.transaction(async (tx) => {
      if (input.email && input.email !== current.email && (await this.findByEmail(workspaceId, input.email, tx))) {
        throw problems.conflict('Já existe um contato com este email no workspace.');
      }
      const [updated] = await tx
        .update(contacts)
        .set({ ...columnsFrom(input, custom), updatedAt: this.#deps.clock.now() })
        .where(eq(contacts.id, id))
        .returning();
      if (!updated) throw problems.notFound('Contato não encontrado.');
      await this.#applyTracking(tx, actor, updated, input, 'api');
      await addContactEvent(tx, workspaceId, id, 'contact.updated', { fields: Object.keys(input) });
      await emitContactEvents(tx, workspaceId, 'contact.updated', [id], updated.updatedAt, {
        fields: Object.keys(input),
      });
      await this.#deps.signals.fieldsChanged(tx, workspaceId, id, changedFields(current, updated));
      await recordAudit(tx, actor, {
        action: 'contacts.update',
        targetType: 'contact',
        targetId: id,
        details: { fields: Object.keys(input) },
      });
    });
    return serializeContact(await this.#find(workspaceId, id));
  }

  /** Grava o consentimento de rastreamento (só o que mudou), com data e origem. */
  async #applyTracking(
    tx: DbExecutor,
    actor: Actor,
    row: ContactRow,
    input: { track_opens?: boolean | null | undefined; track_clicks?: boolean | null | undefined },
    source: string,
  ) {
    const changes: { kind: 'tracking_opens' | 'tracking_clicks'; granted: boolean }[] = [];
    if (typeof input.track_opens === 'boolean') changes.push({ kind: 'tracking_opens', granted: input.track_opens });
    if (typeof input.track_clicks === 'boolean') changes.push({ kind: 'tracking_clicks', granted: input.track_clicks });
    if (changes.length === 0) return;
    const now = this.#deps.clock.now();
    const ip = actor.kind === 'system' ? null : actor.ip;
    await tx
      .update(contacts)
      .set({
        ...(typeof input.track_opens === 'boolean' ? { trackOpens: input.track_opens } : {}),
        ...(typeof input.track_clicks === 'boolean' ? { trackClicks: input.track_clicks } : {}),
        trackingConsentAt: now,
        trackingConsentSource: source,
      })
      .where(eq(contacts.id, row.id));
    await tx.insert(consentRecords).values(
      changes.map((change) => ({
        id: uuidv7(),
        workspaceId: row.workspaceId,
        contactId: row.id,
        kind: change.kind,
        granted: change.granted,
        source,
        ip,
        createdAt: now,
      })),
    );
    await addContactEvent(tx, row.workspaceId, row.id, 'consent.tracking', {
      source,
      ...Object.fromEntries(changes.map((c) => [c.kind, c.granted])),
    });
  }

  /** Consentimento de rastreamento vindo da central de preferências (o próprio contato). */
  async setTrackingFromContact(
    actor: Actor,
    row: ContactRow,
    input: { track_opens: boolean; track_clicks: boolean },
  ): Promise<void> {
    const changed = {
      ...(row.trackOpens !== input.track_opens ? { track_opens: input.track_opens } : {}),
      ...(row.trackClicks !== input.track_clicks ? { track_clicks: input.track_clicks } : {}),
    };
    await this.#deps.db.transaction((tx) => this.#applyTracking(tx, actor, row, changed, 'preference_center'));
  }

  async timeline(actor: Actor, id: string, query: { cursor?: string | undefined; limit: number }) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    await this.#find(workspaceId, id);
    const rows = await this.#deps.db
      .select()
      .from(contactEvents)
      .where(and(eq(contactEvents.contactId, id), ...(query.cursor ? [lt(contactEvents.id, query.cursor)] : [])))
      .orderBy(desc(contactEvents.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((e) => ({ id: e.id, kind: e.kind, data: e.data, occurred_at: e.occurredAt.toISOString() })),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** Exportação dos dados de um contato (direito de acesso, LGPD). */
  async exportContact(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.read', {
      action: 'contacts.export',
      targetType: 'contact',
      targetId: id,
    });
    const contact = await this.get(actor, id);
    const consents = await this.#deps.db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.contactId, id))
      .orderBy(asc(consentRecords.createdAt));
    const events = await this.#deps.db
      .select()
      .from(contactEvents)
      .where(eq(contactEvents.contactId, id))
      .orderBy(asc(contactEvents.occurredAt));
    await recordAudit(this.#deps.db, actor, { action: 'contacts.export', targetType: 'contact', targetId: id });
    return {
      exported_at: this.#deps.clock.now().toISOString(),
      workspace_id: workspaceId,
      contact,
      consents: consents.map((c) => ({
        kind: c.kind,
        list_id: c.listId,
        granted: c.granted,
        source: c.source,
        ip: c.ip,
        created_at: c.createdAt.toISOString(),
      })),
      timeline: events.map((e) => ({ kind: e.kind, data: e.data, occurred_at: e.occurredAt.toISOString() })),
    };
  }

  /**
   * Exclusão (LGPD): apaga o contato, inscrições, consentimentos e linha do tempo. Antes, garante a
   * memória de supressão de tudo o que ele recusou (descadastros por lista; bounce e reclamação globais).
   */
  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'contacts.delete',
      targetType: 'contact',
      targetId: id,
    });
    await this.#deps.db.transaction(async (tx) => {
      const row = await this.#find(workspaceId, id, tx);
      const refused = await tx
        .select({ listId: subscriptions.listId, status: subscriptions.status })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.contactId, id),
            inArray(subscriptions.status, ['unsubscribed', 'bounced', 'complained']),
          ),
        );
      for (const sub of refused) {
        if (sub.status === 'unsubscribed') {
          await this.#deps.suppressions.record(tx, workspaceId, row.email, sub.listId, 'unsubscribed');
        } else {
          await this.#deps.suppressions.record(
            tx,
            workspaceId,
            row.email,
            null,
            sub.status as 'bounced' | 'complained',
          );
        }
      }
      await emitContactEvents(tx, workspaceId, 'contact.deleted', [id], this.#deps.clock.now());
      await tx.delete(contacts).where(eq(contacts.id, id));
      await this.#deps.signals.contactsChanged(tx, workspaceId);
      // O audit log não guarda o email apagado: só o identificador.
      await recordAudit(tx, actor, { action: 'contacts.delete', targetType: 'contact', targetId: id });
    });
  }

  /** Quantidade de contatos do workspace (resumo do console). */
  async count(workspaceId: string): Promise<number> {
    const [row] = await this.#deps.db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(contacts)
      .where(eq(contacts.workspaceId, workspaceId));
    return row?.n ?? 0;
  }
}
