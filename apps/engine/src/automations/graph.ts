/**
 * Automações (seção 5.11): o gatilho fica na raiz e os passos formam um grafo sem ciclos. Cada passo
 * tem saídas nomeadas (`next`, `yes`/`no`, as variações do A/B, os status na lista) que apontam para o
 * passo seguinte; saída sem destino encerra a jornada como concluída.
 */
import { z } from 'zod';
import { conditionSchema, EVENT_NAME, type ConditionNode } from '../segments/conditions.ts';

// ---------------------------------------------------------------------------------------------
// Gatilhos

export const CONTACT_FIELDS_FOR_TRIGGER = [
  'email',
  'first_name',
  'last_name',
  'phone',
  'external_id',
  'language',
  'timezone',
  'address',
] as const;

const fieldRef = z
  .string()
  .regex(/^(email|first_name|last_name|phone|external_id|language|timezone|address|custom\.[a-z][a-z0-9_]{0,49})$/, {
    error: 'Campo inválido.',
  });

export const triggerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list_joined'), list_id: z.uuid() }).strict(),
  z.object({ kind: z.literal('segment_entered'), segment_id: z.uuid() }).strict(),
  z.object({ kind: z.literal('event'), name: z.string().regex(EVENT_NAME, 'Nome de evento inválido.') }).strict(),
  z
    .object({
      kind: z.literal('email_activity'),
      action: z.enum(['opened', 'clicked']),
      broadcast_id: z.uuid().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('field_changed'), field: fieldRef }).strict(),
  z
    .object({
      kind: z.literal('date'),
      /** `created_at` ou um campo personalizado de data. */
      field: z.string().regex(/^(created_at|custom\.[a-z][a-z0-9_]{0,49})$/, { error: 'Campo de data inválido.' }),
      /** `anniversary`: todo ano no mesmo dia e mês (aniversário); `exact`: só na data. */
      mode: z.enum(['anniversary', 'exact']),
      /** Dias antes (negativo) ou depois (positivo) da data. */
      offset_days: z.number().int().min(-365).max(365).default(0),
    })
    .strict(),
]);
export type AutomationTrigger = z.infer<typeof triggerSchema>;
export type TriggerKind = AutomationTrigger['kind'];

// ---------------------------------------------------------------------------------------------
// Passos

const nodeId = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/, { error: 'Id de passo inválido.' });
const target = nodeId.nullable().optional();
const position = z.object({ x: z.number(), y: z.number() }).strict();

const base = { id: nodeId, position: position.optional(), label: z.string().trim().max(80).optional() };

export const LIST_STATUS_OUTPUTS = ['active', 'pending', 'unsubscribed', 'none'] as const;

export const nodeSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...base,
      type: z.literal('wait'),
      config: z
        .object({ amount: z.number().int().min(1).max(10_000), unit: z.enum(['minutes', 'hours', 'days']) })
        .strict(),
      next: target,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('send_email'),
      config: z
        .object({
          template_id: z.uuid(),
          sender_id: z.uuid(),
          subject: z.string().trim().max(250).optional(),
          /** Lista do link de descadastro (e exigida como inscrição ativa); sem ela, vale o descadastro geral. */
          list_id: z.uuid().optional(),
        })
        .strict(),
      next: target,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('condition'),
      config: z.object({ condition: conditionSchema }).strict(),
      yes: target,
      no: target,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('filter'),
      config: z.object({ condition: conditionSchema }).strict(),
      next: target,
    })
    .strict(),
  z
    .object({ ...base, type: z.literal('list_add'), config: z.object({ list_id: z.uuid() }).strict(), next: target })
    .strict(),
  z
    .object({ ...base, type: z.literal('list_remove'), config: z.object({ list_id: z.uuid() }).strict(), next: target })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('ab_split'),
      config: z
        .object({
          variants: z
            .array(
              z
                .object({
                  key: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/),
                  weight: z.number().int().min(1).max(100),
                  next: target,
                })
                .strict(),
            )
            .min(2)
            .max(4),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('webhook'),
      config: z
        .object({
          url: z.url().max(2000),
          /** Só na escrita: guardado cifrado, nunca devolvido. Ausente na edição = mantém o atual. */
          secret: z.string().min(16).max(200).optional(),
          /** Cifrado (interno). */
          secret_enc: z.string().optional(),
          headers: z
            .record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), z.string().max(500))
            .refine((h) => Object.keys(h).length <= 10, { error: 'No máximo 10 cabeçalhos.' })
            .optional(),
        })
        .strict(),
      next: target,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('list_status'),
      config: z.object({ list_id: z.uuid() }).strict(),
      active: target,
      pending: target,
      unsubscribed: target,
      none: target,
    })
    .strict(),
  z.object({ ...base, type: z.literal('exit'), config: z.object({}).strict().default({}) }).strict(),
]);
export type AutomationNode = z.infer<typeof nodeSchema>;
export type NodeType = AutomationNode['type'];

export const MAX_NODES = 100;

export const graphSchema = z
  .object({
    /** Primeiro passo depois do gatilho (nulo = automação ainda vazia). */
    start: nodeId.nullable(),
    nodes: z.array(nodeSchema).max(MAX_NODES),
  })
  .strict();
export type AutomationGraph = z.infer<typeof graphSchema>;

/** Saídas de um passo: nome da saída → passo de destino (nulo = fim). */
export function outputsOf(node: AutomationNode): [string, string | null][] {
  switch (node.type) {
    case 'condition':
      return [
        ['yes', node.yes ?? null],
        ['no', node.no ?? null],
      ];
    case 'ab_split':
      return node.config.variants.map((v) => [v.key, v.next ?? null]);
    case 'list_status':
      return LIST_STATUS_OUTPUTS.map((key) => [key, node[key] ?? null]);
    case 'exit':
      return [];
    default:
      return [['next', node.next ?? null]];
  }
}

/** Problemas estruturais: ids repetidos, destino inexistente, ciclo, passo inalcançável. */
export function validateGraph(graph: AutomationGraph): string[] {
  const issues: string[] = [];
  const byId = new Map<string, AutomationNode>();
  for (const node of graph.nodes) {
    if (byId.has(node.id)) issues.push(`Passo "${node.id}" repetido.`);
    byId.set(node.id, node);
  }
  if (graph.start !== null && !byId.has(graph.start)) issues.push(`O primeiro passo "${graph.start}" não existe.`);
  for (const node of graph.nodes) {
    for (const [output, to] of outputsOf(node)) {
      if (to !== null && !byId.has(to))
        issues.push(`A saída "${output}" do passo "${node.id}" aponta para "${to}", que não existe.`);
    }
    if (node.type === 'ab_split') {
      const keys = node.config.variants.map((v) => v.key);
      if (new Set(keys).size !== keys.length) issues.push(`O teste A/B "${node.id}" repete o nome de uma variação.`);
    }
  }
  if (issues.length > 0) return issues;

  // Sem ciclos (uma jornada sempre termina) e tudo alcançável a partir do primeiro passo.
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    const current = state.get(id);
    if (current === 'visiting') return false;
    if (current === 'done') return true;
    state.set(id, 'visiting');
    const node = byId.get(id);
    for (const [, to] of node ? outputsOf(node) : []) {
      if (to !== null && !visit(to)) return false;
    }
    state.set(id, 'done');
    return true;
  };
  if (graph.start !== null && !visit(graph.start)) {
    issues.push('O fluxo tem um ciclo: um passo leva de volta a um anterior.');
    return issues;
  }
  const unreachable = graph.nodes.filter((n) => !state.has(n.id)).map((n) => n.id);
  if (unreachable.length > 0) issues.push(`Passos sem ligação com o início: ${unreachable.join(', ')}.`);
  return issues;
}

/** Condições usadas nos passos (o service valida campos e listas citados). */
export function conditionsOf(graph: AutomationGraph): ConditionNode[] {
  return graph.nodes.flatMap((n) => (n.type === 'condition' || n.type === 'filter' ? [n.config.condition] : []));
}

export function waitMilliseconds(config: { amount: number; unit: 'minutes' | 'hours' | 'days' }): number {
  const unit = config.unit === 'minutes' ? 60_000 : config.unit === 'hours' ? 3_600_000 : 86_400_000;
  return config.amount * unit;
}

/** O grafo como a API devolve: sem segredo, com `has_secret` no webhook. */
export function publicGraph(graph: AutomationGraph) {
  return {
    start: graph.start,
    nodes: graph.nodes.map((node) => {
      if (node.type !== 'webhook') return node;
      const { secret: _secret, secret_enc: secretEnc, ...config } = node.config;
      return { ...node, config: { ...config, has_secret: Boolean(secretEnc) } };
    }),
  };
}
