/**
 * Quem está chamando: sessão do console (cookie `HttpOnly; SameSite=Lax` + CSRF por cabeçalho) ou
 * chave de API (`Authorization: Bearer am_...`). Na API `/v1`, a sessão do console precisa dizer em
 * qual workspace está (`X-Argos-Workspace`); a chave de API já pertence a um.
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor, Permission, UserActor } from '../access/permissions.ts';
import type { ClientInfo, ConsoleSession } from '../auth/service.ts';
import type { Services } from '../context.ts';

export const CONSOLE_COOKIE = 'argos_session';
export const CSRF_HEADER = 'x-argos-csrf';
export const WORKSPACE_HEADER = 'x-argos-workspace';

/** Rotas que aceitam POST sem CSRF: ainda não há sessão (login, ativação, entrada do suporte). */
const CSRF_EXEMPT = new Set([
  '/console-api/session',
  '/console-api/activation',
  '/console-api/support-session',
  '/console-api/login-codes',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare module 'fastify' {
  interface FastifyRequest {
    consoleSession: ConsoleSession | null;
    /** Ator resolvido da API `/v1` (cache por requisição). */
    v1Actor: Actor | null;
  }
}

export function clientInfo(request: FastifyRequest): ClientInfo {
  const userAgent = request.headers['user-agent'];
  return { ip: request.ip, userAgent: typeof userAgent === 'string' ? userAgent : null };
}

export const pathOf = (request: FastifyRequest) => request.url.split('?', 1)[0] ?? '';

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

export function impersonatorLabel(session: ConsoleSession): string | null {
  const imp = session.impersonator;
  return imp ? `${imp.name} <${imp.email}> (suporte da plataforma)` : null;
}

/** Ator de usuário do console num workspace (ou fora de workspace, nas rotas da conta). */
export async function userActor(
  services: Services,
  session: ConsoleSession,
  workspaceId: string | null,
  ip: string | null,
): Promise<UserActor> {
  let permissions = new Set<Permission>();
  if (workspaceId) {
    if (session.user.role === 'owner') {
      if (!(await services.workspaces.exists(workspaceId))) throw problems.notFound('Workspace não encontrado.');
    } else {
      const granted = await services.workspaces.membership(session.user.id, workspaceId);
      if (!granted) throw problems.forbidden('workspace', 'Você não tem acesso a este workspace.');
      permissions = new Set(granted);
    }
  }
  return {
    kind: 'user',
    userId: session.user.id,
    email: session.user.email,
    name: session.user.name,
    role: session.user.role,
    workspaceId,
    permissions,
    ip,
    impersonator: impersonatorLabel(session),
  };
}

/** Sessão ativa (2FA concluído). `allowPending` só nas etapas do próprio 2FA. */
export function requireSession(request: FastifyRequest, options: { allowPending?: boolean } = {}): ConsoleSession {
  const session = request.consoleSession;
  if (!session) throw problems.unauthorized('Entre no console para continuar.');
  if (session.stage === 'pending_2fa' && !options.allowPending) {
    throw problems.unauthorized('Conclua a verificação em duas etapas.');
  }
  return session;
}

/** Ator do console para as rotas da conta (sem workspace). */
export async function consoleActor(services: Services, request: FastifyRequest): Promise<UserActor> {
  return userActor(services, requireSession(request), null, request.ip);
}

/** Ator da API `/v1`: chave de API ou sessão do console com o workspace no cabeçalho. */
export async function v1Actor(services: Services, request: FastifyRequest): Promise<Actor> {
  if (request.v1Actor) return request.v1Actor;
  const token = bearer(request);
  let actor: Actor;
  if (token) {
    const key = await services.apiKeys.resolve(token, request.ip);
    if (!key) throw problems.unauthorized('Chave de API inválida ou revogada.');
    actor = key;
  } else {
    const session = requireSession(request);
    const header = request.headers[WORKSPACE_HEADER];
    const workspaceId = typeof header === 'string' && UUID.test(header) ? header : null;
    if (!workspaceId) throw problems.unprocessable('Informe o workspace (cabeçalho X-Argos-Workspace).');
    actor = await userActor(services, session, workspaceId, request.ip);
  }
  request.v1Actor = actor;
  return actor;
}

/** Lê a sessão do cookie e confere o CSRF nas chamadas que mudam algo. */
export function registerSessionHook(app: FastifyInstance, services: Services): void {
  app.decorateRequest('consoleSession', null);
  app.decorateRequest('v1Actor', null);
  app.addHook('preHandler', async (request) => {
    const path = pathOf(request);
    const isConsole = path.startsWith('/console-api/');
    const isV1 = path.startsWith('/v1/');
    if (!isConsole && !isV1) return;
    if (isV1 && bearer(request)) return; // chave de API: sem cookie, sem CSRF
    const token = request.cookies[CONSOLE_COOKIE];
    request.consoleSession = token ? await services.auth.resolve(token) : null;
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (mutating && request.consoleSession && !(request.method === 'POST' && CSRF_EXEMPT.has(path))) {
      if (request.headers[CSRF_HEADER] !== request.consoleSession.csrfToken) {
        throw problems.forbidden('csrf', 'Token CSRF ausente ou inválido. Recarregue a página.');
      }
    }
  });
}
