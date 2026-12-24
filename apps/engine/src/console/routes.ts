import { problems } from '@argos/server-kit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AccountGate } from '../silo/account-gate.ts';
import type { ClientInfo, ConsoleAuthService, ConsoleSession, IssuedConsoleSession } from './auth-service.ts';

export const CONSOLE_COOKIE = 'argos_session';
export const CSRF_HEADER = 'x-argos-csrf';
const CSRF_EXEMPT = new Set(['/console-api/session', '/console-api/activation']);

declare module 'fastify' {
  interface FastifyRequest {
    consoleSession: ConsoleSession | null;
  }
}

const credentialRateLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

function clientInfo(request: FastifyRequest): ClientInfo {
  const userAgent = request.headers['user-agent'];
  return { ip: request.ip, userAgent: typeof userAgent === 'string' ? userAgent : null };
}

/**
 * API do console (sessão por cookie `HttpOnly; SameSite=Lax`, CSRF por cabeçalho). Só o mínimo da
 * Fase 2: ativação da conta, login, sessão atual e logout.
 */
export function registerConsoleRoutes(
  app: FastifyInstance,
  auth: ConsoleAuthService,
  cookieSecure: boolean,
  account?: AccountGate,
): void {
  const setCookie = (reply: FastifyReply, issued: IssuedConsoleSession) =>
    reply.setCookie(CONSOLE_COOKIE, issued.token, {
      httpOnly: true,
      secure: cookieSecure,
      sameSite: 'lax',
      path: '/',
      expires: issued.expiresAt,
    });

  app.decorateRequest('consoleSession', null);
  app.addHook('preHandler', async (request) => {
    if (!request.url.startsWith('/console-api/')) return;
    const token = request.cookies[CONSOLE_COOKIE];
    request.consoleSession = token ? await auth.resolve(token) : null;
    const path = request.url.split('?', 1)[0] ?? '';
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (mutating && request.consoleSession && !(request.method === 'POST' && CSRF_EXEMPT.has(path))) {
      if (request.headers[CSRF_HEADER] !== request.consoleSession.csrfToken) {
        throw problems.forbidden('csrf', 'Token CSRF ausente ou inválido. Recarregue a página.');
      }
    }
  });

  app.post('/console-api/activation', credentialRateLimit, async (request, reply) => {
    const body = z.object({ token: z.string().min(20).max(200), password: z.string().max(256) }).parse(request.body);
    const issued = await auth.activate(body.token, body.password, clientInfo(request));
    setCookie(reply, issued);
    return { user: issued.user };
  });

  app.post('/console-api/session', credentialRateLimit, async (request, reply) => {
    const body = z.object({ email: z.email(), password: z.string().min(1).max(256) }).parse(request.body);
    const issued = await auth.login(body.email, body.password, clientInfo(request));
    setCookie(reply, issued);
    return { user: issued.user };
  });

  app.get('/console-api/session', (request) => {
    const session = request.consoleSession;
    if (!session) throw problems.unauthorized('Sem sessão.');
    return { user: session.user, csrf_token: session.csrfToken, expires_at: session.expiresAt.toISOString() };
  });

  if (account) {
    /** Estado da conta: o console mostra a tela de bloqueio quando `suspended`. */
    app.get('/console-api/account', async (request) => {
      if (!request.consoleSession) throw problems.unauthorized('Sem sessão.');
      const suspension = await account.suspension();
      return { suspended: suspension !== null, suspension };
    });

    /** Exportação de dados do owner (LGPD), aberta mesmo com a conta suspensa. */
    app.get('/console-api/data-export', async (request, reply) => {
      const session = request.consoleSession;
      if (!session) throw problems.unauthorized('Sem sessão.');
      if (session.user.role !== 'owner')
        throw problems.forbidden('data.export', 'Só o owner exporta os dados da conta.');
      const data = await account.exportData();
      return reply
        .header(
          'content-disposition',
          `attachment; filename="argos-mail-dados-${new Date().toISOString().slice(0, 10)}.json"`,
        )
        .send(data);
    });
  }

  app.delete('/console-api/session', async (request, reply) => {
    if (request.consoleSession) await auth.logout(request.consoleSession.sessionId);
    reply.clearCookie(CONSOLE_COOKIE, { httpOnly: true, secure: cookieSecure, sameSite: 'lax', path: '/' });
    return reply.status(204).send();
  });
}
