import { describe, expect, it } from 'vitest';
import {
  allowedTransitions,
  assertTransition,
  canTransition,
  InvalidTransitionError,
  TENANT_STATUSES,
  type TenantStatus,
} from './state-machine.ts';

/** Tabela esperada, escrita à parte da implementação: a seção 3.2 da especificação. */
const VALID: readonly [TenantStatus, TenantStatus][] = [
  ['pending_payment', 'provisioning'],
  ['pending_payment', 'canceled'],
  ['provisioning', 'active'],
  ['provisioning', 'canceled'],
  ['active', 'suspended'],
  ['active', 'canceled'],
  ['suspended', 'active'],
  ['suspended', 'canceled'],
  ['canceled', 'active'],
  ['canceled', 'deleted'],
];

const isValid = (from: TenantStatus, to: TenantStatus) => VALID.some(([f, t]) => f === from && t === to);

const ALL_PAIRS = TENANT_STATUSES.flatMap((from) => TENANT_STATUSES.map((to) => [from, to] as const));

describe('máquina de estados do tenant', () => {
  it.each(VALID)('permite %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => {
      assertTransition(from, to);
    }).not.toThrow();
  });

  it.each(ALL_PAIRS.filter(([from, to]) => !isValid(from, to)))('recusa %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
    expect(() => {
      assertTransition(from, to);
    }).toThrow(InvalidTransitionError);
  });

  it('cobre as 36 combinações de estado', () => {
    expect(ALL_PAIRS).toHaveLength(36);
    expect(ALL_PAIRS.filter(([from, to]) => canTransition(from, to))).toHaveLength(VALID.length);
  });

  it('deleted é terminal e nenhum estado volta para pending_payment', () => {
    expect(allowedTransitions('deleted')).toEqual([]);
    for (const from of TENANT_STATUSES) expect(canTransition(from, 'pending_payment')).toBe(false);
  });

  it('a mensagem de erro diz a transição recusada', () => {
    expect(() => {
      assertTransition('deleted', 'active');
    }).toThrow('deleted → active');
  });
});
