/**
 * Bloqueio da conta suspensa (seção 4.4): a API `/v1` e o console respondem 402 com uma mensagem
 * clara; continuam abertos só o acesso (para ver a tela de bloqueio), o estado da conta e as
 * exportações de dados (LGPD). Páginas públicas (descadastro, preferências) nunca são bloqueadas.
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance } from 'fastify';
import type { SiloSuspension } from '../db/schema.ts';

export interface AccountGate {
  suspension(): Promise<SiloSuspension | null>;
}

/** Rotas do console que funcionam com a conta suspensa. */
export const OPEN_WHEN_SUSPENDED = new Set([
  '/console-api/session',
  '/console-api/activation',
  '/console-api/account',
  '/console-api/brand',
  '/console-api/billing',
  '/console-api/data-export',
  '/console-api/login-codes',
  '/console-api/support-session',
  '/console-api/totp/setup',
  '/console-api/totp/verification',
]);

/** Exportação de um contato (direito de acesso, LGPD) também continua aberta. */
const CONTACT_EXPORT = /^\/v1\/contacts\/[0-9a-f-]{36}\/export$/i;

export const SUSPENDED_DETAIL =
  'A conta está suspensa por falta de pagamento. Os envios estão pausados; pague a fatura em aberto para reativar na hora.';

export function registerAccountGate(app: FastifyInstance, gate: AccountGate): void {
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?', 1)[0] ?? '';
    const guarded =
      (path.startsWith('/v1/') && !(request.method === 'GET' && CONTACT_EXPORT.test(path))) ||
      path === '/mcp' ||
      (path.startsWith('/console-api/') && !OPEN_WHEN_SUSPENDED.has(path));
    if (!guarded) return;
    if (await gate.suspension()) throw problems.paymentRequired(SUSPENDED_DETAIL);
  });
}
