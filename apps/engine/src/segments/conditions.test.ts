import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  compileCondition,
  conditionSchema,
  referencesOf,
  usesRelativeDates,
  validateCondition,
  type ConditionNode,
} from './conditions.ts';

const dialect = new PgDialect();
const NOW = new Date('2026-12-20T12:00:00Z');
const custom = new Map([
  ['plano', 'text' as const],
  ['ultimo_pedido', 'date' as const],
  ['pontos', 'number' as const],
]);

function compile(node: ConditionNode) {
  return dialect.sqlToQuery(compileCondition(node, { now: NOW, customTypes: custom }));
}

describe('condições de segmento', () => {
  it('aceita uma árvore E/OU com negação e recusa chaves desconhecidas', () => {
    const tree = conditionSchema.parse({
      type: 'group',
      operator: 'and',
      conditions: [
        { type: 'event', name: 'compra', within_days: 30, negate: true },
        {
          type: 'group',
          operator: 'or',
          conditions: [
            { type: 'field', field: 'custom.plano', operator: 'equals', value: 'pro' },
            { type: 'list', list_id: '0190a000-0000-7000-8000-000000000001' },
          ],
        },
      ],
    });
    expect(validateCondition(tree, custom)).toEqual([]);
    expect(usesRelativeDates(tree)).toBe(true);
    expect(referencesOf(tree).listIds).toEqual(['0190a000-0000-7000-8000-000000000001']);
    expect(() =>
      conditionSchema.parse({ type: 'field', field: 'email', operator: 'equals', value: 'x', sql: '1' }),
    ).toThrow();
  });

  it('valida campo, operador e valor pelo tipo do campo', () => {
    expect(validateCondition({ type: 'field', field: 'custom.nao_existe', operator: 'is_set' }, custom)).toHaveLength(
      1,
    );
    expect(
      validateCondition({ type: 'field', field: 'custom.pontos', operator: 'contains', value: 'a' }, custom)[0],
    ).toMatch(/operador/);
    expect(
      validateCondition({ type: 'field', field: 'custom.pontos', operator: 'gt', value: 'dez' }, custom)[0],
    ).toMatch(/número/);
    expect(
      validateCondition({ type: 'field', field: 'custom.ultimo_pedido', operator: 'not_in_last_days' }, custom)[0],
    ).toMatch(/dias/);
    expect(
      validateCondition({ type: 'field', field: 'created_at', operator: 'before', value: '20/12/2026' }, custom)[0],
    ).toMatch(/data/);
  });

  it('todo valor vai como parâmetro (nada do cliente entra no texto do SQL)', () => {
    const malicious = "x'); DROP TABLE contacts; --";
    const query = compile({
      type: 'group',
      operator: 'or',
      conditions: [
        { type: 'field', field: 'first_name', operator: 'contains', value: malicious },
        { type: 'event', name: 'compra', properties: [{ path: 'produto.sku', operator: 'equals', value: malicious }] },
        { type: 'field', field: 'custom.plano', operator: 'in', value: [malicious] },
      ],
    });
    expect(query.sql).not.toContain('DROP TABLE');
    expect(query.params.some((p) => typeof p === 'string' && p.toLowerCase().includes('drop table'))).toBe(true);
  });

  it('datas relativas usam o relógio da aplicação, em dias de calendário de São Paulo', () => {
    const query = compile({ type: 'field', field: 'custom.ultimo_pedido', operator: 'not_in_last_days', days: 30 });
    expect(query.params).toContain('2026-11-20');
    expect(query.params).toContain('2026-12-20');
    expect(query.sql).toMatch(/NOT coalesce/);
    const event = compile({ type: 'event', name: 'compra', within_days: 30, negate: true });
    expect(event.params).toContain('2026-11-20T12:00:00.000Z');
  });

  it('campo inexistente vira falso (nunca um nome de coluna vindo de fora)', () => {
    const query = compile({ type: 'field', field: 'password_hash', operator: 'is_set' });
    expect(query.sql).toBe('false');
  });
});
