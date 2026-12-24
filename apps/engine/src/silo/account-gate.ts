/**
 * Bloqueio da conta suspensa (seção 4.4): a API `/v1` e o console respondem 402 com uma mensagem
 * clara; continuam abertos só a sessão (para ver a tela de bloqueio), o estado da conta e a
 * exportação de dados do owner (LGPD).
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance } from 'fastify';
import type { SiloSuspension } from '../db/schema.ts';

export interface AccountGate {
  suspension(): Promise<SiloSuspension | null>;
  exportData(): Promise<unknown>;
}

/** Rotas do console que funcionam com a conta suspensa. */
export const OPEN_WHEN_SUSPENDED = new Set([
  '/console-api/session',
  '/console-api/activation',
  '/console-api/account',
  '/console-api/data-export',
]);

export const SUSPENDED_DETAIL =
  'A conta está suspensa por falta de pagamento. Os envios estão pausados; pague a fatura em aberto para reativar na hora.';

export function registerAccountGate(app: FastifyInstance, gate: AccountGate): void {
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?', 1)[0] ?? '';
    const guarded = path.startsWith('/v1/') || (path.startsWith('/console-api/') && !OPEN_WHEN_SUSPENDED.has(path));
    if (!guarded) return;
    if (await gate.suspension()) throw problems.paymentRequired(SUSPENDED_DETAIL);
  });
}
