/**
 * Condições de segmento (seção 5.4): uma árvore E/OU sobre campos do contato (inclusive os
 * personalizados), inscrição em listas, atividade de email e eventos personalizados, com negação e
 * janelas de tempo. A mesma árvore serve às condições de entrada e às ramificações das automações.
 *
 * A árvore vira um `WHERE` sobre `contacts c`. Nomes de coluna saem de uma lista fixa; todo valor
 * informado pelo cliente vai como parâmetro. Datas relativas ("nos últimos X dias") usam o relógio da
 * aplicação, nunca o `now()` do banco: o resultado é o mesmo em teste com relógio fixo e em produção.
 */
import { addDays, BILLING_TIME_ZONE, toCalendarDate } from '@argos/shared/dates';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { FieldType } from '../contacts/fields.ts';

export const TEXT_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'is_set',
  'is_not_set',
] as const;
export const NUMBER_OPERATORS = ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'is_set', 'is_not_set'] as const;
export const DATE_OPERATORS = [
  'on',
  'before',
  'after',
  'in_last_days',
  'not_in_last_days',
  'in_next_days',
  'is_set',
  'is_not_set',
] as const;
export const JSON_OPERATORS = ['equals', 'not_equals', 'is_set', 'is_not_set'] as const;
export const PROPERTY_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_set',
  'is_not_set',
] as const;
export const COMPARISONS = ['gt', 'gte', 'eq', 'lte', 'lt'] as const;

const ALL_FIELD_OPERATORS = [...new Set([...TEXT_OPERATORS, ...NUMBER_OPERATORS, ...DATE_OPERATORS])] as [
  string,
  ...string[],
];
export type FieldOperator =
  (typeof TEXT_OPERATORS)[number] | (typeof NUMBER_OPERATORS)[number] | (typeof DATE_OPERATORS)[number];
export type PropertyOperator = (typeof PROPERTY_OPERATORS)[number];
export type Comparison = (typeof COMPARISONS)[number];

export type ConditionValue = string | number | string[];

export interface FieldCondition {
  type: 'field';
  /** Campo padrão (`first_name`, `created_at`…) ou personalizado (`custom.<chave>`). */
  field: string;
  operator: FieldOperator;
  value?: ConditionValue | undefined;
  /** Para os operadores de dias (`in_last_days`, `not_in_last_days`, `in_next_days`). */
  days?: number | undefined;
}

export interface ListCondition {
  type: 'list';
  list_id: string;
  /** Status na lista (padrão: inscrito). */
  status?: 'active' | 'pending' | 'unsubscribed' | 'bounced' | 'complained' | undefined;
  negate?: boolean | undefined;
}

export interface EmailCondition {
  type: 'email';
  action: 'received' | 'opened' | 'clicked';
  broadcast_id?: string | undefined;
  /** Só com `clicked`: o link exato. */
  link_url?: string | undefined;
  within_days?: number | undefined;
  negate?: boolean | undefined;
}

export interface PropertyFilter {
  /** Caminho na propriedade do evento, com pontos (`itens.0.sku` não; `pedido.total` sim). */
  path: string;
  operator: PropertyOperator;
  value?: string | number | undefined;
}

export interface EventCondition {
  type: 'event';
  name: string;
  within_days?: number | undefined;
  properties?: PropertyFilter[] | undefined;
  /** Sem `aggregate`: "fez pelo menos uma vez". Com ele: quantas vezes ou o valor somado (centavos). */
  aggregate?: { fn: 'count' | 'sum_value'; operator: Comparison; value: number } | undefined;
  negate?: boolean | undefined;
}

export interface GroupCondition {
  type: 'group';
  operator: 'and' | 'or';
  conditions: ConditionNode[];
  negate?: boolean | undefined;
}

export type ConditionNode = GroupCondition | FieldCondition | ListCondition | EmailCondition | EventCondition;

export const MAX_CONDITION_DEPTH = 5;
export const MAX_CONDITIONS = 50;
const MAX_DAYS = 3650;

const days = z.number().int().min(1).max(MAX_DAYS);
const value = z.union([z.string().max(500), z.number(), z.array(z.string().max(200)).min(1).max(100)]);
export const EVENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/;
const PROPERTY_PATH = /^[a-zA-Z0-9_]{1,64}(\.[a-zA-Z0-9_]{1,64}){0,4}$/;

const fieldCondition = z
  .object({
    type: z.literal('field'),
    field: z.string().max(60),
    operator: z.enum(ALL_FIELD_OPERATORS) as z.ZodType<FieldOperator>,
    value: value.optional(),
    days: days.optional(),
  })
  .strict();

const listCondition = z
  .object({
    type: z.literal('list'),
    list_id: z.uuid(),
    status: z.enum(['active', 'pending', 'unsubscribed', 'bounced', 'complained']).optional(),
    negate: z.boolean().optional(),
  })
  .strict();

const emailCondition = z
  .object({
    type: z.literal('email'),
    action: z.enum(['received', 'opened', 'clicked']),
    broadcast_id: z.uuid().optional(),
    link_url: z.url().max(2000).optional(),
    within_days: days.optional(),
    negate: z.boolean().optional(),
  })
  .strict()
  .refine((c) => c.link_url === undefined || c.action === 'clicked', {
    error: 'O link só vale para "clicou".',
    path: ['link_url'],
  });

const eventCondition = z
  .object({
    type: z.literal('event'),
    name: z.string().regex(EVENT_NAME, 'Nome de evento inválido.'),
    within_days: days.optional(),
    properties: z
      .array(
        z
          .object({
            path: z.string().regex(PROPERTY_PATH, 'Caminho de propriedade inválido.'),
            operator: z.enum(PROPERTY_OPERATORS),
            value: z.union([z.string().max(500), z.number()]).optional(),
          })
          .strict(),
      )
      .max(10)
      .optional(),
    aggregate: z
      .object({
        fn: z.enum(['count', 'sum_value']),
        operator: z.enum(COMPARISONS),
        value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .optional(),
    negate: z.boolean().optional(),
  })
  .strict();

export const conditionSchema: z.ZodType<ConditionNode> = z.lazy(() =>
  z.union([
    z
      .object({
        type: z.literal('group'),
        operator: z.enum(['and', 'or']),
        conditions: z.array(conditionSchema).max(MAX_CONDITIONS),
        negate: z.boolean().optional(),
      })
      .strict(),
    fieldCondition,
    listCondition,
    emailCondition,
    eventCondition,
  ]),
);

// ---------------------------------------------------------------------------------------------
// Campos

interface FieldSpec {
  type: FieldType;
  /** Expressão SQL da coluna (lista fixa, nunca vinda do cliente). */
  column: string;
}

export const STANDARD_FIELDS: Record<string, FieldSpec> = {
  email: { type: 'text', column: 'c.email' },
  first_name: { type: 'text', column: 'c.first_name' },
  last_name: { type: 'text', column: 'c.last_name' },
  phone: { type: 'text', column: 'c.phone' },
  external_id: { type: 'text', column: 'c.external_id' },
  language: { type: 'text', column: 'c.language' },
  timezone: { type: 'text', column: 'c.timezone' },
  city: { type: 'text', column: "c.address->>'city'" },
  state: { type: 'text', column: "c.address->>'state'" },
  country: { type: 'text', column: "c.address->>'country'" },
  created_at: { type: 'date', column: 'c.created_at' },
  updated_at: { type: 'date', column: 'c.updated_at' },
};

const CUSTOM_KEY = /^custom\.([a-z][a-z0-9_]{0,49})$/;

/** Tipo de um campo da condição (padrão ou personalizado) ou nulo se não existe. */
export function fieldType(field: string, customTypes: ReadonlyMap<string, FieldType>): FieldType | null {
  const standard = STANDARD_FIELDS[field];
  if (standard) return standard.type;
  const key = CUSTOM_KEY.exec(field)?.[1];
  return key ? (customTypes.get(key) ?? null) : null;
}

function operatorsFor(type: FieldType): readonly string[] {
  switch (type) {
    case 'text':
      return TEXT_OPERATORS;
    case 'number':
      return NUMBER_OPERATORS;
    case 'date':
      return DATE_OPERATORS;
    case 'json':
      return JSON_OPERATORS;
  }
}

// ---------------------------------------------------------------------------------------------
// Validação (o que o schema não sabe: tipos dos campos personalizados, limites da árvore)

export function validateCondition(node: ConditionNode, customTypes: ReadonlyMap<string, FieldType>): string[] {
  const issues: string[] = [];
  let count = 0;
  const visit = (current: ConditionNode, depth: number, path: string) => {
    if (depth > MAX_CONDITION_DEPTH) {
      issues.push(`${path}: a árvore passa de ${String(MAX_CONDITION_DEPTH)} níveis.`);
      return;
    }
    if (current.type === 'group') {
      current.conditions.forEach((child, i) => {
        visit(child, depth + 1, `${path}.conditions[${String(i)}]`);
      });
      return;
    }
    count++;
    if (current.type !== 'field') return;
    const type = fieldType(current.field, customTypes);
    if (!type) {
      issues.push(`${path}: o campo "${current.field}" não existe.`);
      return;
    }
    if (!operatorsFor(type).includes(current.operator)) {
      issues.push(`${path}: o operador "${current.operator}" não vale para campos do tipo ${type}.`);
      return;
    }
    const op = current.operator;
    if (op === 'is_set' || op === 'is_not_set') return;
    if (op === 'in_last_days' || op === 'not_in_last_days' || op === 'in_next_days') {
      if (current.days === undefined) issues.push(`${path}: informe o número de dias.`);
      return;
    }
    const v = current.value;
    if (v === undefined) {
      issues.push(`${path}: informe o valor.`);
      return;
    }
    if (op === 'in' || op === 'not_in') {
      if (!Array.isArray(v)) issues.push(`${path}: "${op}" espera uma lista de valores.`);
      return;
    }
    if (Array.isArray(v)) {
      issues.push(`${path}: uma lista só vale para "in" e "not_in".`);
      return;
    }
    if (type === 'number' && typeof v !== 'number') issues.push(`${path}: esperado um número.`);
    if (type === 'date' && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))) {
      issues.push(`${path}: esperada uma data (AAAA-MM-DD).`);
    }
  };
  visit(node, 1, 'definition');
  if (count > MAX_CONDITIONS) issues.push(`A árvore tem mais de ${String(MAX_CONDITIONS)} condições.`);
  return issues;
}

/** Tem condição que depende da data de hoje (recalcular todo dia). */
export function usesRelativeDates(node: ConditionNode): boolean {
  switch (node.type) {
    case 'group':
      return node.conditions.some(usesRelativeDates);
    case 'field':
      return (
        node.operator === 'in_last_days' || node.operator === 'not_in_last_days' || node.operator === 'in_next_days'
      );
    case 'email':
    case 'event':
      return node.within_days !== undefined;
    case 'list':
      return false;
  }
}

/** Listas e campanhas citadas (o service confere que existem no workspace). */
export function referencesOf(node: ConditionNode): { listIds: string[]; broadcastIds: string[] } {
  const listIds = new Set<string>();
  const broadcastIds = new Set<string>();
  const visit = (current: ConditionNode) => {
    if (current.type === 'group') current.conditions.forEach(visit);
    else if (current.type === 'list') listIds.add(current.list_id);
    else if (current.type === 'email' && current.broadcast_id) broadcastIds.add(current.broadcast_id);
  };
  visit(node);
  return { listIds: [...listIds], broadcastIds: [...broadcastIds] };
}

// ---------------------------------------------------------------------------------------------
// Compilação para SQL

export interface CompileContext {
  now: Date;
  customTypes: ReadonlyMap<string, FieldType>;
  /** Fuso dos dias de calendário ("hoje", "nos últimos X dias" para campos de data). */
  timeZone?: string;
}

const TRUE = sql`true`;
const FALSE = sql`false`;

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** `NOT coalesce(x, false)`: a negação inclui quem não tem o valor (nulo). */
function not(expression: SQL): SQL {
  return sql`NOT coalesce((${expression}), false)`;
}

function compare(left: SQL, op: Comparison | 'gt' | 'gte' | 'lt' | 'lte' | 'equals', right: SQL): SQL {
  switch (op) {
    case 'gt':
      return sql`${left} > ${right}`;
    case 'gte':
      return sql`${left} >= ${right}`;
    case 'lt':
      return sql`${left} < ${right}`;
    case 'lte':
      return sql`${left} <= ${right}`;
    case 'eq':
    case 'equals':
      return sql`${left} = ${right}`;
  }
}

/** Expressão do campo no tipo certo para comparar. */
function fieldExpression(field: string, type: FieldType, timeZone: string): SQL {
  const standard = STANDARD_FIELDS[field];
  if (standard) {
    return type === 'date'
      ? sql`((${sql.raw(standard.column)}) AT TIME ZONE ${timeZone})::date`
      : sql.raw(`(${standard.column})`);
  }
  const key = CUSTOM_KEY.exec(field)?.[1] ?? '';
  // A chave já foi validada pela regex (letras, números e _); vai como parâmetro mesmo assim.
  switch (type) {
    case 'text':
      return sql`(c.custom->>${key}::text)`;
    case 'number':
      return sql`(CASE WHEN jsonb_typeof(c.custom->${key}::text) = 'number' THEN (c.custom->>${key}::text)::numeric END)`;
    case 'date':
      // Datas personalizadas ficam como AAAA-MM-DD (ou com hora): o dia de calendário é o prefixo.
      return sql`(CASE WHEN (c.custom->>${key}::text) ~ '^\\d{4}-\\d{2}-\\d{2}' THEN left(c.custom->>${key}::text, 10)::date END)`;
    case 'json':
      return sql`(c.custom->${key}::text)`;
  }
}

function compileField(node: FieldCondition, ctx: CompileContext): SQL {
  const type = fieldType(node.field, ctx.customTypes);
  if (!type) return FALSE;
  const timeZone = ctx.timeZone ?? BILLING_TIME_ZONE;
  const expr = fieldExpression(node.field, type, timeZone);
  const op = node.operator;
  if (op === 'is_set') {
    return type === 'text' ? sql`coalesce(${expr}, '') <> ''` : sql`${expr} IS NOT NULL`;
  }
  if (op === 'is_not_set') {
    return type === 'text' ? sql`coalesce(${expr}, '') = ''` : sql`${expr} IS NULL`;
  }
  if (type === 'date') {
    const today = toCalendarDate(ctx.now, timeZone);
    const n = node.days ?? 0;
    switch (op) {
      case 'in_last_days':
        return sql`${expr} BETWEEN ${addDays(today, -n)}::date AND ${today}::date`;
      case 'not_in_last_days':
        return not(sql`${expr} BETWEEN ${addDays(today, -n)}::date AND ${today}::date`);
      case 'in_next_days':
        return sql`${expr} BETWEEN ${today}::date AND ${addDays(today, n)}::date`;
      case 'on':
        return sql`${expr} = ${String(node.value)}::date`;
      case 'before':
        return sql`${expr} < ${String(node.value)}::date`;
      case 'after':
        return sql`${expr} > ${String(node.value)}::date`;
      default:
        return FALSE;
    }
  }
  if (type === 'number') {
    const v = sql`${Number(node.value)}::numeric`;
    switch (op) {
      case 'equals':
        return sql`${expr} = ${v}`;
      case 'not_equals':
        return not(sql`${expr} = ${v}`);
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return compare(expr, op, v);
      default:
        return FALSE;
    }
  }
  if (type === 'json') {
    const text = sql`(${expr})::text`;
    const v = sql`${String(node.value)}`;
    if (op === 'equals') return sql`${text} = ${v}`;
    if (op === 'not_equals') return not(sql`${text} = ${v}`);
    return FALSE;
  }
  // Texto: comparação sem diferenciar maiúsculas.
  const lower = sql`lower(${expr})`;
  const v = typeof node.value === 'string' ? node.value.toLowerCase() : '';
  switch (op) {
    case 'equals':
      return sql`${lower} = ${v}`;
    case 'not_equals':
      return not(sql`${lower} = ${v}`);
    case 'contains':
      return sql`${lower} LIKE ${`%${escapeLike(v)}%`}`;
    case 'not_contains':
      return not(sql`${lower} LIKE ${`%${escapeLike(v)}%`}`);
    case 'starts_with':
      return sql`${lower} LIKE ${`${escapeLike(v)}%`}`;
    case 'ends_with':
      return sql`${lower} LIKE ${`%${escapeLike(v)}`}`;
    case 'in':
    case 'not_in': {
      const values = JSON.stringify((Array.isArray(node.value) ? node.value : []).map((x) => x.toLowerCase()));
      const inList = sql`${lower} IN (SELECT jsonb_array_elements_text(${values}::jsonb))`;
      return op === 'in' ? inList : not(inList);
    }
    default:
      return FALSE;
  }
}

function cutoff(ctx: CompileContext, withinDays: number | undefined): SQL | null {
  if (withinDays === undefined) return null;
  return sql`${new Date(ctx.now.getTime() - withinDays * 86_400_000).toISOString()}::timestamptz`;
}

function compileList(node: ListCondition): SQL {
  const exists = sql`EXISTS (SELECT 1 FROM subscriptions s WHERE s.contact_id = c.id AND s.list_id = ${node.list_id}::uuid AND s.status = ${node.status ?? 'active'})`;
  return node.negate ? sql`NOT ${exists}` : exists;
}

function compileEmail(node: EmailCondition, ctx: CompileContext): SQL {
  const since = cutoff(ctx, node.within_days);
  const broadcast = node.broadcast_id ? sql` AND m.broadcast_id = ${node.broadcast_id}::uuid` : sql``;
  let exists: SQL;
  if (node.action === 'received') {
    exists = sql`EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.sent_at IS NOT NULL${broadcast}${
      since ? sql` AND m.sent_at >= ${since}` : sql``
    })`;
  } else if (node.action === 'clicked' && node.link_url === undefined && since === null) {
    exists = sql`EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.clicked_at IS NOT NULL${broadcast})`;
  } else if (node.action === 'opened' && since === null) {
    exists = sql`EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.opened_at IS NOT NULL${broadcast})`;
  } else {
    // Com janela de tempo ou link específico: pelos eventos (toda abertura e todo clique ficam lá).
    // Um clique conta como abertura (imagens bloqueadas não registram o pixel).
    const kinds = node.action === 'opened' ? sql`e.kind IN ('open', 'click')` : sql`e.kind = 'click'`;
    const link = node.link_url ? sql` AND e.data->>'url' = ${node.link_url}` : sql``;
    exists = sql`EXISTS (SELECT 1 FROM messages m JOIN message_events e ON e.message_id = m.id WHERE m.contact_id = c.id AND ${kinds}${link}${broadcast}${
      since ? sql` AND e.occurred_at >= ${since}` : sql``
    })`;
  }
  return node.negate ? sql`NOT ${exists}` : exists;
}

function compileProperty(filter: PropertyFilter): SQL {
  const path = `{${filter.path.split('.').join(',')}}`;
  const text = sql`(e.properties #>> ${path}::text[])`;
  const number = sql`(CASE WHEN jsonb_typeof(e.properties #> ${path}::text[]) = 'number' THEN (e.properties #>> ${path}::text[])::numeric END)`;
  switch (filter.operator) {
    case 'is_set':
      return sql`${text} IS NOT NULL`;
    case 'is_not_set':
      return sql`${text} IS NULL`;
    case 'equals':
      return typeof filter.value === 'number'
        ? sql`${number} = ${filter.value}::numeric`
        : sql`lower(${text}) = ${(typeof filter.value === 'string' ? filter.value : '').toLowerCase()}`;
    case 'not_equals':
      return typeof filter.value === 'number'
        ? not(sql`${number} = ${filter.value}::numeric`)
        : not(sql`lower(${text}) = ${(typeof filter.value === 'string' ? filter.value : '').toLowerCase()}`);
    case 'contains':
      return sql`lower(${text}) LIKE ${`%${escapeLike((typeof filter.value === 'string' ? filter.value : '').toLowerCase())}%`}`;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return compare(number, filter.operator, sql`${Number(filter.value ?? 0)}::numeric`);
  }
}

function compileEvent(node: EventCondition, ctx: CompileContext): SQL {
  const since = cutoff(ctx, node.within_days);
  const filters = [
    sql`e.contact_id = c.id`,
    sql`e.name = ${node.name}`,
    ...(since ? [sql`e.occurred_at >= ${since}`] : []),
    ...(node.properties ?? []).map(compileProperty),
  ];
  const where = sql.join(filters, sql` AND `);
  let expression: SQL;
  if (node.aggregate) {
    const measure = node.aggregate.fn === 'count' ? sql`count(*)` : sql`coalesce(sum(e.value_cents), 0)`;
    expression = compare(
      sql`(SELECT ${measure} FROM custom_events e WHERE ${where})`,
      node.aggregate.operator,
      sql`${node.aggregate.value}`,
    );
  } else {
    expression = sql`EXISTS (SELECT 1 FROM custom_events e WHERE ${where})`;
  }
  return node.negate ? not(expression) : expression;
}

export function compileCondition(node: ConditionNode, ctx: CompileContext): SQL {
  switch (node.type) {
    case 'group': {
      if (node.conditions.length === 0) return node.negate ? FALSE : TRUE;
      const parts = node.conditions.map((child) => sql`(${compileCondition(child, ctx)})`);
      const joined = sql.join(parts, node.operator === 'and' ? sql` AND ` : sql` OR `);
      return node.negate ? not(joined) : sql`(${joined})`;
    }
    case 'field':
      return compileField(node, ctx);
    case 'list':
      return compileList(node);
    case 'email':
      return compileEmail(node, ctx);
    case 'event':
      return compileEvent(node, ctx);
  }
}

/** Árvore vazia (todos os contatos). */
export const EMPTY_CONDITION: GroupCondition = { type: 'group', operator: 'and', conditions: [] };
