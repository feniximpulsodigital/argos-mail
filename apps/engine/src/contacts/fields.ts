/**
 * Campos personalizados do contato (texto, número, data, JSON), definidos por workspace. Valores de
 * campos não definidos são recusados, para não virar um depósito sem estrutura.
 */
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { customFields } from '../db/schema.ts';

export type FieldType = 'text' | 'number' | 'date' | 'json';

export const fieldInputSchema = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{0,49}$/, 'Use letras minúsculas, números e _ (começando por letra), até 50 caracteres.'),
  label: z.string().trim().min(1).max(120),
  type: z.enum(['text', 'number', 'date', 'json']),
});

const MAX_TEXT = 2000;
const MAX_JSON_BYTES = 16_384;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Converte e valida um valor para o tipo do campo; devolve a mensagem de erro em vez de lançar. */
export function coerceFieldValue(
  type: FieldType,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  switch (type) {
    case 'text': {
      const text =
        typeof value === 'string'
          ? value
          : typeof value === 'number' || typeof value === 'boolean'
            ? String(value)
            : null;
      if (text === null) return { ok: false, message: 'esperado texto' };
      if (text.length > MAX_TEXT) return { ok: false, message: `texto maior que ${String(MAX_TEXT)} caracteres` };
      return { ok: true, value: text };
    }
    case 'number': {
      const parsed =
        typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim().replace(',', '.')) : NaN;
      if (!Number.isFinite(parsed)) return { ok: false, message: 'esperado número' };
      return { ok: true, value: parsed };
    }
    case 'date': {
      if (typeof value !== 'string') return { ok: false, message: 'esperada data (AAAA-MM-DD)' };
      const trimmed = value.trim();
      const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
      const iso = br ? `${br[3] ?? ''}-${br[2] ?? ''}-${br[1] ?? ''}` : trimmed;
      if (!ISO_DATE.test(iso) || Number.isNaN(Date.parse(iso)))
        return { ok: false, message: 'esperada data (AAAA-MM-DD)' };
      return { ok: true, value: iso };
    }
    case 'json': {
      let parsed: unknown = value;
      if (typeof value === 'string') {
        try {
          parsed = JSON.parse(value) as unknown;
        } catch {
          return { ok: false, message: 'JSON inválido' };
        }
      }
      if (JSON.stringify(parsed).length > MAX_JSON_BYTES) return { ok: false, message: 'JSON grande demais (16 KB)' };
      return { ok: true, value: parsed };
    }
  }
}

export class FieldsService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async definitions(workspaceId: string): Promise<Map<string, FieldType>> {
    const rows = await this.#db
      .select({ key: customFields.key, type: customFields.type })
      .from(customFields)
      .where(eq(customFields.workspaceId, workspaceId));
    return new Map(rows.map((row) => [row.key, row.type]));
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'contacts.read');
    const rows = await this.#db
      .select()
      .from(customFields)
      .where(eq(customFields.workspaceId, workspaceId))
      .orderBy(asc(customFields.createdAt));
    return rows.map((row) => ({ id: row.id, key: row.key, label: row.label, type: row.type }));
  }

  async create(actor: Actor, input: z.infer<typeof fieldInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'contacts.write', {
      action: 'fields.create',
      details: { key: input.key },
    });
    const id = uuidv7();
    const inserted = await this.#db
      .insert(customFields)
      .values({ id, workspaceId, key: input.key, label: input.label, type: input.type })
      .onConflictDoNothing()
      .returning({ id: customFields.id });
    if (inserted.length === 0) throw problems.conflict(`Já existe um campo com a chave "${input.key}".`);
    await recordAudit(this.#db, actor, { action: 'fields.create', targetType: 'field', targetId: id, details: input });
    return { id, ...input };
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'contacts.write', {
      action: 'fields.delete',
      targetType: 'field',
      targetId: id,
    });
    const deleted = await this.#db
      .delete(customFields)
      .where(and(eq(customFields.id, id), eq(customFields.workspaceId, workspaceId)))
      .returning({ key: customFields.key });
    if (deleted.length === 0) throw problems.notFound('Campo não encontrado.');
    await recordAudit(this.#db, actor, {
      action: 'fields.delete',
      targetType: 'field',
      targetId: id,
      details: { key: deleted[0]?.key },
    });
  }
}

/** Valida um objeto de campos personalizados contra as definições; devolve os valores convertidos ou os erros. */
export function validateCustom(
  definitions: ReadonlyMap<string, FieldType>,
  input: Record<string, unknown>,
): { values: Record<string, unknown>; errors: string[] } {
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const [key, raw] of Object.entries(input)) {
    const type = definitions.get(key);
    if (!type) {
      errors.push(`campo personalizado inexistente: ${key}`);
      continue;
    }
    const result = coerceFieldValue(type, raw);
    if (result.ok) values[key] = result.value;
    else errors.push(`${key}: ${result.message}`);
  }
  return { values, errors };
}
