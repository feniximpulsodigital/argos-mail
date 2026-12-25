/**
 * Zod → JSON Schema para as ferramentas do assistente. O modo estrito da Claude aceita um
 * subconjunto do JSON Schema: todo objeto com `additionalProperties: false`, sem recursão, sem
 * limites numéricos nem de tamanho. Esses limites saem do schema enviado e continuam valendo na
 * validação local (Zod) antes de qualquer execução.
 */
import { z } from 'zod';
import type { ProviderTool } from './types.ts';

const DROPPED = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'pattern',
  'minProperties',
  'maxProperties',
]);
const FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);

interface Sanitized {
  schema: Record<string, unknown>;
  strict: boolean;
}

function walk(node: unknown, state: { strict: boolean }): unknown {
  if (Array.isArray(node)) return node.map((item) => walk(item, state));
  if (node === null || typeof node !== 'object') return node;
  const source = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (DROPPED.has(key)) continue;
    if (key === 'format' && (typeof value !== 'string' || !FORMATS.has(value))) continue;
    if (key === '$ref') state.strict = false;
    if (key === 'additionalProperties' && value !== false) {
      // Dicionário livre: o modo estrito devolveria `{}` em silêncio.
      state.strict = false;
      out[key] = walk(value, state);
      continue;
    }
    out[key] = walk(value, state);
  }
  if (out['type'] === 'object' && out['additionalProperties'] === undefined) out['additionalProperties'] = false;
  return out;
}

export function toProviderSchema(input: z.ZodType): Sanitized {
  const raw = z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  const state = { strict: true };
  const schema = walk(raw, state) as Record<string, unknown>;
  if (schema['$defs'] !== undefined || schema['definitions'] !== undefined) state.strict = false;
  return { schema, strict: state.strict };
}

export function providerTool(tool: { name: string; description: string; input: z.ZodType }): ProviderTool {
  const { schema, strict } = toProviderSchema(tool.input);
  return { name: tool.name, description: tool.description, schema, strict };
}
