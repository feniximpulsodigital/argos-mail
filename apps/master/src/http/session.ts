/**
 * Sessão do painel por cookie (`HttpOnly; SameSite=Lax`, `Secure` fora do dev) e CSRF por
 * double-submit: toda requisição que altera estado em `/api/` precisa do cabeçalho
 * `x-argos-csrf` igual ao token da sessão (ADR-0012).
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '../auth/permissions.ts';
import type { AuthService, IssuedSession, RequestInfo, ResolvedSession } from '../auth/service.ts';

export const SESSION_COOKIE = 'argos_master_session';
export const CSRF_HEADER = 'x-argos-csrf';

/** Rotas que alteram estado sem sessão prévia (o login cria a sessão). */
const CSRF_EXEMPT = new Set(['/api/auth/login']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

declare module 'fastify' {
  interface FastifyRequest {
    session: ResolvedSession | null;
  }
}

export interface SessionPluginOptions {
  auth: AuthService;
  cookieSecure: boolean;
}

export function requestInfo(request: FastifyRequest): RequestInfo {
  const userAgent = request.headers['user-agent'];
  return { ip: request.ip, userAgent: typeof userAgent === 'string' ? userAgent : null };
}

export function setSessionCookie(reply: FastifyReply, issued: IssuedSession, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, issued.token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    expires: issued.expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
}

/** Exige sessão completa (2FA feito) e devolve o ator da requisição. */
export function requireActor(request: FastifyRequest): { session: ResolvedSession; actor: Actor } {
  const session = request.session;
  if (session?.stage !== 'active') throw problems.unauthorized('Faça login para continuar.');
  return {
    session,
    actor: {
      kind: 'user',
      userId: session.user.id,
      label: session.user.email,
      role: session.user.role,
      ip: request.ip,
    },
  };
}

/** Exige a sessão intermediária do login (senha conferida, falta o 2FA). */
export function requirePendingSession(request: FastifyRequest): ResolvedSession {
  const session = request.session;
  if (session?.stage !== 'pending_2fa') throw problems.unauthorized('Comece pelo login com email e senha.');
  return session;
}

export function registerSessionHandling(app: FastifyInstance, options: SessionPluginOptions): void {
  app.decorateRequest('session', null);

  app.addHook('preHandler', async (request) => {
    if (!request.url.startsWith('/api/')) return;
    const token = request.cookies[SESSION_COOKIE];
    request.session = token ? await options.auth.resolve(token) : null;

    const path = request.url.split('?', 1)[0] ?? '';
    if (SAFE_METHODS.has(request.method) || CSRF_EXEMPT.has(path) || !request.session) return;
    if (request.headers[CSRF_HEADER] !== request.session.csrfToken) {
      throw problems.forbidden('csrf', 'Token CSRF ausente ou inválido. Recarregue a página.');
    }
  });
}
