/**
 * Importação de contatos por CSV (seção 5.2): envio do arquivo → mapeamento de colunas → processamento
 * em lotes numa fila (pg-boss), com upsert por email e relatório (criados, atualizados, ignorados,
 * erros por linha). A memória de supressão vale aqui: quem saiu de uma lista entra descadastrado
 * nela, e quem deu bounce ou reclamou entra bloqueado em todas.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import { systemActor, type Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import {
  consentRecords,
  contactEvents,
  contactImports,
  contacts,
  lists,
  subscriptions,
  type ContactAddress,
  type ImportMapping,
  type ImportRowError,
} from '../db/schema.ts';
import type { UsageService } from '../usage/service.ts';
import { inspectCsv, parseCsv, suggestMapping } from './csv.ts';
import { coerceFieldValue, type FieldsService } from './fields.ts';
import type { Signals } from '../automations/signals.ts';
import type { Suppressions } from './suppression.ts';
import { emitContactEvents, emitSubscriptionEvents } from '../webhooks/outbox.ts';

export const MAX_IMPORT_BYTES = 30 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 500_000;
export const IMPORT_BATCH_SIZE = 1000;
const MAX_REPORTED_ERRORS = 1000;

const BASE_TARGETS = ['email', 'first_name', 'last_name', 'phone', 'external_id', 'language', 'timezone'] as const;
const ADDRESS_KEYS = ['street', 'number', 'complement', 'district', 'city', 'state', 'postal_code', 'country'] as const;
type AddressKey = (typeof ADDRESS_KEYS)[number];

export const importMappingSchema = z.object({
  columns: z.record(z.string(), z.string().max(80)),
  list_ids: z.array(z.uuid()).max(50).default([]),
  update_existing: z.boolean().default(true),
});

const emailSchema = z.email();

export interface ImportsDeps {
  db: Database;
  clock: Clock;
  usage: UsageService;
  fields: FieldsService;
  suppressions: Suppressions;
  signals: Signals;
  /** Coloca o processamento na fila (pg-boss); nos testes, processa na hora. */
  enqueue: (importId: string) => Promise<void>;
}

type ImportRow = typeof contactImports.$inferSelect;

function decode(buffer: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    // Planilhas antigas exportam em Latin-1 / Windows-1252.
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

function serializeImport(row: ImportRow) {
  return {
    id: row.id,
    filename: row.filename,
    status: row.status,
    mapping: row.mapping,
    total_rows: row.totalRows,
    processed_rows: row.processedRows,
    created: row.createdCount,
    updated: row.updatedCount,
    skipped: row.skippedCount,
    errors_count: row.errorCount,
    errors: row.errors,
    failure: row.failure,
    created_at: row.createdAt.toISOString(),
    started_at: row.startedAt?.toISOString() ?? null,
    finished_at: row.finishedAt?.toISOString() ?? null,
    duration_ms: row.durationMs,
  };
}

interface ParsedRecord {
  row: number;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  externalId: string | null;
  language: string | null;
  timezone: string | null;
  address: ContactAddress | null;
  custom: Record<string, unknown>;
}

export class ImportsService {
  readonly #deps: ImportsDeps;

  constructor(deps: ImportsDeps) {
    this.#deps = deps;
  }

  async #find(workspaceId: string, id: string): Promise<ImportRow> {
    const [row] = await this.#deps.db
      .select()
      .from(contactImports)
      .where(and(eq(contactImports.id, id), eq(contactImports.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Importação não encontrada.');
    return row;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const rows = await this.#deps.db
      .select()
      .from(contactImports)
      .where(eq(contactImports.workspaceId, workspaceId))
      .orderBy(desc(contactImports.createdAt))
      .limit(50);
    return rows.map((row) => ({ ...serializeImport(row), errors: undefined }));
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    return serializeImport(await this.#find(workspaceId, id));
  }

  /** Passo 1: recebe o arquivo e devolve o cabeçalho, uma prévia e a sugestão de mapeamento. */
  async upload(actor: Actor, filename: string, content: Buffer) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', { action: 'imports.create' });
    if (content.length === 0) throw problems.unprocessable('O arquivo está vazio.');
    if (content.length > MAX_IMPORT_BYTES) throw problems.unprocessable('O arquivo passa de 30 MB. Divida em partes.');
    const info = inspectCsv(decode(content));
    if (info.header.length === 0) throw problems.unprocessable('Não encontrei o cabeçalho do CSV.');
    if (info.total > MAX_IMPORT_ROWS) {
      throw problems.unprocessable(
        `O arquivo tem mais de ${MAX_IMPORT_ROWS.toLocaleString('pt-BR')} linhas. Divida em partes.`,
      );
    }
    const id = uuidv7();
    await this.#deps.db.insert(contactImports).values({
      id,
      workspaceId,
      filename: filename.slice(0, 200) || 'contatos.csv',
      status: 'uploaded',
      content,
      totalRows: info.total,
      createdByUserId: actor.kind === 'user' ? actor.userId : null,
      createdAt: this.#deps.clock.now(),
    });
    await recordAudit(this.#deps.db, actor, {
      action: 'imports.create',
      targetType: 'import',
      targetId: id,
      details: { filename, rows: info.total },
    });
    const customKeys = [...(await this.#deps.fields.definitions(workspaceId)).keys()];
    return {
      id,
      header: info.header,
      preview: info.preview,
      total_rows: info.total,
      suggested_mapping: suggestMapping(info.header, customKeys),
    };
  }

  /** Passo 2: confirma o mapeamento e põe na fila. */
  async start(actor: Actor, id: string, input: z.infer<typeof importMappingSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'contacts.write', {
      action: 'imports.start',
      targetType: 'import',
      targetId: id,
    });
    if (input.list_ids.length > 0) assertCan(actor, 'lists.write');
    const row = await this.#find(workspaceId, id);
    if (row.status !== 'uploaded') throw problems.conflict('Esta importação já foi iniciada.');
    const definitions = await this.#deps.fields.definitions(workspaceId);
    const targets = Object.values(input.columns).filter((target) => target !== '' && target !== 'ignore');
    if (targets.filter((t) => t === 'email').length !== 1) {
      throw problems.unprocessable('Escolha exatamente uma coluna para o email.');
    }
    for (const target of targets) {
      const valid =
        (BASE_TARGETS as readonly string[]).includes(target) ||
        (target.startsWith('address.') && (ADDRESS_KEYS as readonly string[]).includes(target.slice(8))) ||
        (target.startsWith('custom.') && definitions.has(target.slice(7)));
      if (!valid) throw problems.unprocessable(`Destino desconhecido no mapeamento: ${target}.`);
    }
    if (new Set(targets).size !== targets.length) throw problems.unprocessable('Duas colunas vão para o mesmo campo.');
    if (input.list_ids.length > 0) {
      const found = await this.#deps.db
        .select({ id: lists.id })
        .from(lists)
        .where(and(eq(lists.workspaceId, workspaceId), inArray(lists.id, input.list_ids)));
      if (found.length !== new Set(input.list_ids).size)
        throw problems.unprocessable('Lista inexistente no mapeamento.');
    }
    const mapping: ImportMapping = {
      columns: input.columns,
      list_ids: input.list_ids,
      update_existing: input.update_existing,
    };
    await this.#deps.db.update(contactImports).set({ mapping, status: 'queued' }).where(eq(contactImports.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'imports.start',
      targetType: 'import',
      targetId: id,
      details: { lists: input.list_ids, update_existing: input.update_existing },
    });
    await this.#deps.enqueue(id);
    return serializeImport(await this.#find(workspaceId, id));
  }

  /** Worker: processa uma importação na fila. Idempotente na retomada: só pega `queued`. */
  async process(id: string): Promise<void> {
    const { db, clock } = this.#deps;
    const startedAt = clock.now();
    const [claimed] = await db
      .update(contactImports)
      .set({ status: 'running', startedAt })
      .where(and(eq(contactImports.id, id), eq(contactImports.status, 'queued')))
      .returning();
    if (!claimed?.content || !claimed.mapping) return;
    try {
      await this.#run(claimed, claimed.content, claimed.mapping);
      const finished = clock.now();
      await db
        .update(contactImports)
        .set({
          status: 'completed',
          content: null,
          finishedAt: finished,
          durationMs: finished.getTime() - startedAt.getTime(),
        })
        .where(eq(contactImports.id, id));
      await recordAudit(db, systemActor('importação de contatos', claimed.workspaceId), {
        action: 'imports.completed',
        targetType: 'import',
        targetId: id,
      });
      void this.#deps.usage.checkSoftLimits().catch(() => undefined);
    } catch (error) {
      await db
        .update(contactImports)
        .set({
          status: 'failed',
          content: null,
          failure: error instanceof Error ? error.message.slice(0, 500) : 'erro desconhecido',
          finishedAt: clock.now(),
        })
        .where(eq(contactImports.id, id));
      throw error;
    }
  }

  async #run(job: ImportRow, content: Buffer, mapping: ImportMapping): Promise<void> {
    const { db, usage, fields } = this.#deps;
    const workspaceId = job.workspaceId;
    const definitions = await fields.definitions(workspaceId);
    const listRows = mapping.list_ids.length
      ? await db
          .select()
          .from(lists)
          .where(and(eq(lists.workspaceId, workspaceId), inArray(lists.id, mapping.list_ids)))
      : [];
    const settings = await usage.settings();
    const hardLimit =
      settings && !settings.overage_enabled && settings.limits.contacts !== null ? settings.limits.contacts : null;

    const report = { processed: 0, created: 0, updated: 0, skipped: 0, errorCount: 0, errors: [] as ImportRowError[] };
    const fail = (row: number, message: string) => {
      report.errorCount++;
      if (report.errors.length < MAX_REPORTED_ERRORS) report.errors.push({ row, message });
    };
    const seen = new Set<string>();
    let header: string[] | null = null;
    let index: { column: number; target: string }[] = [];
    let batch: ParsedRecord[] = [];
    let rowNumber = 1;

    const flush = async () => {
      if (batch.length === 0) return;
      await this.#writeBatch(job, mapping, listRows, batch, hardLimit, report, fail);
      report.processed += batch.length;
      batch = [];
      await db
        .update(contactImports)
        .set({
          processedRows: report.processed + report.errorCount,
          createdCount: report.created,
          updatedCount: report.updated,
          skippedCount: report.skipped,
          errorCount: report.errorCount,
          errors: report.errors,
        })
        .where(eq(contactImports.id, job.id));
    };

    for (const cells of parseCsv(decode(content))) {
      if (!header) {
        header = cells.map((c) => c.trim());
        index = header
          .map((name, column) => ({ column, target: mapping.columns[name] ?? '' }))
          .filter((entry) => entry.target !== '' && entry.target !== 'ignore');
        continue;
      }
      rowNumber++;
      const record: ParsedRecord = {
        row: rowNumber,
        email: '',
        firstName: null,
        lastName: null,
        phone: null,
        externalId: null,
        language: null,
        timezone: null,
        address: null,
        custom: {},
      };
      let rowError: string | null = null;
      for (const { column, target } of index) {
        const value = (cells[column] ?? '').trim();
        if (target === 'email') record.email = value.toLowerCase();
        else if (value === '') continue;
        else if (target === 'first_name') record.firstName = value.slice(0, 120);
        else if (target === 'last_name') record.lastName = value.slice(0, 120);
        else if (target === 'phone') record.phone = value.slice(0, 40);
        else if (target === 'external_id') record.externalId = value.slice(0, 200);
        else if (target === 'language') record.language = value.slice(0, 20);
        else if (target === 'timezone') record.timezone = value.slice(0, 60);
        else if (target.startsWith('address.')) {
          record.address = { ...record.address, [target.slice(8) as AddressKey]: value.slice(0, 200) };
        } else if (target.startsWith('custom.')) {
          const key = target.slice(7);
          const type = definitions.get(key);
          if (!type) continue;
          const coerced = coerceFieldValue(type, value);
          if (coerced.ok) record.custom[key] = coerced.value;
          else rowError = `${key}: ${coerced.message}`;
        }
      }
      if (!record.email || !emailSchema.safeParse(record.email).success) {
        fail(rowNumber, record.email ? `email inválido: ${record.email.slice(0, 100)}` : 'sem email');
        continue;
      }
      if (rowError) {
        fail(rowNumber, rowError);
        continue;
      }
      if (seen.has(record.email)) {
        fail(rowNumber, `email repetido no arquivo: ${record.email}`);
        continue;
      }
      seen.add(record.email);
      batch.push(record);
      if (batch.length >= IMPORT_BATCH_SIZE) await flush();
    }
    await flush();
  }

  async #writeBatch(
    job: ImportRow,
    mapping: ImportMapping,
    listRows: (typeof lists.$inferSelect)[],
    batch: ParsedRecord[],
    hardLimit: number | null,
    report: { created: number; updated: number; skipped: number },
    fail: (row: number, message: string) => void,
  ): Promise<void> {
    const { db, clock, suppressions } = this.#deps;
    const workspaceId = job.workspaceId;
    const now = clock.now();
    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ email: contacts.email })
        .from(contacts)
        .where(
          and(
            eq(contacts.workspaceId, workspaceId),
            inArray(
              contacts.email,
              batch.map((r) => r.email),
            ),
          ),
        );
      const existingEmails = new Set(existing.map((e) => e.email));
      let accepted = batch;
      if (hardLimit !== null) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7120301)`);
        const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(contacts);
        let remaining = Math.max(0, hardLimit - n);
        accepted = batch.filter((record) => {
          if (existingEmails.has(record.email)) return true;
          if (remaining > 0) {
            remaining--;
            return true;
          }
          fail(record.row, 'limite de contatos do plano atingido');
          return false;
        });
      }
      if (!mapping.update_existing) {
        report.skipped += accepted.filter((r) => existingEmails.has(r.email)).length;
      }
      if (accepted.length === 0) return;
      const values = accepted.map((r) => ({
        id: uuidv7(),
        workspaceId,
        email: r.email,
        firstName: r.firstName,
        lastName: r.lastName,
        phone: r.phone,
        externalId: r.externalId,
        language: r.language,
        timezone: r.timezone,
        address: r.address,
        custom: r.custom,
        createdAt: now,
        updatedAt: now,
      }));
      const insert = tx.insert(contacts).values(values);
      const written = mapping.update_existing
        ? await insert
            .onConflictDoUpdate({
              target: [contacts.workspaceId, contacts.email],
              set: {
                firstName: sql`coalesce(excluded.first_name, ${contacts.firstName})`,
                lastName: sql`coalesce(excluded.last_name, ${contacts.lastName})`,
                phone: sql`coalesce(excluded.phone, ${contacts.phone})`,
                externalId: sql`coalesce(excluded.external_id, ${contacts.externalId})`,
                language: sql`coalesce(excluded.language, ${contacts.language})`,
                timezone: sql`coalesce(excluded.timezone, ${contacts.timezone})`,
                address: sql`case when excluded.address is null then ${contacts.address} else coalesce(${contacts.address}, '{}'::jsonb) || excluded.address end`,
                custom: sql`${contacts.custom} || excluded.custom`,
                updatedAt: now,
              },
            })
            .returning({ id: contacts.id, email: contacts.email, inserted: sql<boolean>`(xmax = 0)` })
        : await insert
            .onConflictDoNothing()
            .returning({ id: contacts.id, email: contacts.email, inserted: sql<boolean>`true` });
      const created = written.filter((w) => w.inserted);
      await this.#deps.signals.contactsChanged(tx, workspaceId);
      const webhookExtra = { source: 'import', import_id: job.id };
      await emitContactEvents(
        tx,
        workspaceId,
        'contact.created',
        created.map((c) => c.id),
        now,
        webhookExtra,
      );
      await emitContactEvents(
        tx,
        workspaceId,
        'contact.updated',
        written.filter((w) => !w.inserted).map((w) => w.id),
        now,
        webhookExtra,
      );
      report.created += created.length;
      report.updated += written.length - created.length;
      if (created.length > 0) {
        await tx.insert(contactEvents).values(
          created.map((c) => ({
            id: uuidv7(),
            workspaceId,
            contactId: c.id,
            kind: 'contact.imported',
            data: { import_id: job.id },
            occurredAt: now,
          })),
        );
      }
      if (listRows.length === 0) return;

      // Inscrições: só cria as que não existem (nunca muda o status de quem já está na lista).
      const ids = new Map(written.map((w) => [w.email, w.id]));
      if (!mapping.update_existing) {
        const others = await tx
          .select({ id: contacts.id, email: contacts.email })
          .from(contacts)
          .where(
            and(
              eq(contacts.workspaceId, workspaceId),
              inArray(
                contacts.email,
                accepted.map((r) => r.email),
              ),
            ),
          );
        for (const o of others) ids.set(o.email, o.id);
      }
      const states = await suppressions.stateForMany(tx, workspaceId, [...ids.keys()]);
      const rows = [...ids.entries()].flatMap(([email, contactId]) =>
        listRows.map((list) => {
          const state = states.get(email);
          const status: 'active' | 'unsubscribed' | 'bounced' | 'complained' = state?.global
            ? state.global === 'unsubscribed'
              ? 'unsubscribed'
              : state.global
            : state?.lists.has(list.id)
              ? 'unsubscribed'
              : 'active';
          return {
            listId: list.id,
            contactId,
            workspaceId,
            status,
            source: `import:${job.id}`,
            ...(status === 'active' ? { confirmedAt: now } : {}),
            createdAt: now,
            updatedAt: now,
          };
        }),
      );
      for (let i = 0; i < rows.length; i += 5000) {
        const inserted = await tx
          .insert(subscriptions)
          .values(rows.slice(i, i + 5000))
          .onConflictDoNothing()
          .returning({
            listId: subscriptions.listId,
            contactId: subscriptions.contactId,
            status: subscriptions.status,
          });
        const active = inserted.filter((s) => s.status === 'active');
        for (const list of listRows) {
          await emitSubscriptionEvents(
            tx,
            workspaceId,
            'contact.subscribed',
            list,
            active.filter((s) => s.listId === list.id).map((s) => s.contactId),
            now,
            `import:${job.id}`,
          );
          await this.#deps.signals.listJoined(
            tx,
            workspaceId,
            list.id,
            active.filter((s) => s.listId === list.id).map((s) => s.contactId),
          );
        }
        if (active.length > 0) {
          await tx.insert(consentRecords).values(
            active.map((s) => ({
              id: uuidv7(),
              workspaceId,
              contactId: s.contactId,
              kind: 'subscription' as const,
              listId: s.listId,
              granted: true,
              source: `import:${job.id}`,
              createdAt: now,
            })),
          );
        }
      }
    });
  }
}
