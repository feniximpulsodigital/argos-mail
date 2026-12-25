/**
 * Rotas da IA (seção 5.15):
 *
 * - `/mcp`: servidor MCP (Streamable HTTP). Aceita token OAuth (`amo_…`) ou chave de API (`am_…`).
 * - `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) e `/.well-known/oauth-authorization-server`
 *   (RFC 8414): descoberta para os clientes MCP.
 * - `/oauth/*`: servidor de autorização (código + PKCE, registro dinâmico, revogação).
 * - `/console-api/oauth/*`: dados e decisão da tela de consentimento (sessão do console).
 * - `/v1/ai/*`: configuração (BYOK), conexões de IA, conversas do assistente e confirmações.
 *
 * Rotas finas: validam e chamam os services, que conferem permissão e gravam o audit log.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { problems } from '@argos/server-kit';
import { CLIENT_INFO_META_KEY, type AuthInfo } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../access/permissions.ts';
import type { Services } from '../context.ts';
import { requireSession, userActor, v1Actor } from '../http/actor.ts';
import { createMcpEndpoint } from './mcp.ts';
import { ACCESS_TOKEN_PREFIX, approvalSchema, authorizeQuerySchema, OAuthError } from './oauth.ts';
import { aiSettingsUpdateSchema, assistantMessageSchema, conversationInputSchema } from './service.ts';

const idParams = z.object({ id: z.uuid() });
const MAX_CLIENT_NAME = 60;

/** Cabeçalhos de CORS das rotas de descoberta e de token (clientes MCP rodando no navegador). */
function cors(reply: FastifyReply): FastifyReply {
  return reply
    .header('access-control-allow-origin', '*')
    .header('access-control-allow-methods', 'GET, POST, OPTIONS')
    .header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version');
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  return /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? null;
}

/** Corpo de formulário (já interpretado): o primeiro valor de cada campo. */
function formOf(body: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!body || typeof body !== 'object') return out;
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    const first: unknown = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string') out[key] = first;
  }
  return out;
}

/** Nome do cliente MCP informado na própria mensagem (para o audit log); nunca é confiável para permissão. */
function mcpClientName(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const params = (body as { params?: unknown }).params;
  if (!params || typeof params !== 'object') return null;
  const legacy = (params as { clientInfo?: { name?: unknown } }).clientInfo?.name;
  const meta = (params as { _meta?: Record<string, unknown> })._meta?.[CLIENT_INFO_META_KEY] as
    { name?: unknown } | undefined;
  const name = typeof meta?.name === 'string' ? meta.name : typeof legacy === 'string' ? legacy : null;
  const clean = name
    ?.replace(/[^\p{L}\p{N} ._-]/gu, '')
    .trim()
    .slice(0, MAX_CLIENT_NAME);
  return clean === undefined || clean === '' ? null : clean;
}

function sendOAuthError(reply: FastifyReply, error: OAuthError): FastifyReply {
  return cors(reply)
    .status(error.status)
    .header('cache-control', 'no-store')
    .send({ error: error.code, error_description: error.message });
}

/** Erros de OAuth na tela de consentimento viram 422 em problem+json, como o resto do console. */
async function consoleOAuth<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OAuthError) throw problems.unprocessable(error.message);
    throw error;
  }
}

function errorPage(reply: FastifyReply, message: string): FastifyReply {
  const escaped = message.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
  return reply
    .status(400)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .send(
      `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Argos Mail</title></head>` +
        `<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
        `<h1 style="font-size:1.25rem">Não foi possível conectar a IA</h1><p>${escaped}</p></body></html>`,
    );
}

export function registerAiRoutes(
  app: FastifyInstance,
  services: Services,
  options: { version: string; mcpPerMinute: number; oauthPerMinute: number },
): void {
  const { ai } = services;
  const { oauth } = ai;
  const mcp = createMcpEndpoint(services, options.version);
  const publicOrigin = new URL(oauth.issuer).origin;
  app.addHook('onClose', async () => {
    await mcp.close();
  });

  // --- Descoberta ------------------------------------------------------------------------------
  const resourceMetadata = (_request: FastifyRequest, reply: FastifyReply) =>
    cors(reply).header('cache-control', 'public, max-age=3600').send(oauth.protectedResourceMetadata());
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);
  app.get('/.well-known/oauth-authorization-server', (_request, reply) =>
    cors(reply).header('cache-control', 'public, max-age=3600').send(oauth.authorizationServerMetadata()),
  );
  for (const url of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
    '/oauth/token',
    '/oauth/register',
    '/oauth/revoke',
  ]) {
    app.options(url, (_request, reply) => cors(reply).status(204).send());
  }

  // --- MCP -------------------------------------------------------------------------------------
  const challenge = (reply: FastifyReply, detail: string) =>
    reply
      .status(401)
      .header('www-authenticate', `Bearer resource_metadata="${oauth.resourceMetadataUrl}"`)
      .header('content-type', 'application/problem+json')
      .send({ type: 'about:blank', title: 'Não autenticado', status: 401, detail });

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    config: {
      rateLimit: {
        max: options.mcpPerMinute,
        timeWindow: '1 minute',
        keyGenerator: (request: FastifyRequest) => {
          const token = bearer(request);
          return token ? `mcp:${token.slice(-24)}` : `mcp-ip:${request.ip}`;
        },
      },
    },
    handler: async (request, reply) => {
      // Proteção contra DNS rebinding (exigida pela especificação): Origin presente precisa ser o nosso.
      const origin = request.headers.origin;
      if (typeof origin === 'string' && origin !== publicOrigin) {
        return reply.status(403).send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Origin não permitido.' },
        });
      }
      const token = bearer(request);
      if (!token) return challenge(reply, 'Conecte com OAuth ou use uma chave de API como Bearer.');
      const client = mcpClientName(request.body);
      let actor: Actor | null;
      let clientId: string;
      if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
        actor = await oauth.resolveAccess(token, request.ip);
        clientId = actor?.kind === 'user' ? (actor.via ?? 'oauth') : 'oauth';
      } else {
        const key = await services.apiKeys.resolve(token, request.ip);
        actor = key ? { ...key, via: client ? `MCP (${client})` : 'MCP' } : null;
        clientId = key ? `api_key:${key.keyId}` : 'api_key';
      }
      if (!actor?.workspaceId) return challenge(reply, 'Token inválido, expirado ou revogado.');
      await ai.ensureEnabled(actor.workspaceId);

      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === 'content-length') continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const webRequest = new Request(new URL(request.url, publicOrigin), { method: request.method, headers });
      const authInfo: AuthInfo = {
        token,
        clientId,
        scopes: [...actor.permissions],
        resource: new URL(oauth.resource),
        extra: { actor },
      };
      const response = await mcp.fetch(webRequest, {
        authInfo,
        ...(request.method === 'POST' ? { parsedBody: request.body } : {}),
      });
      reply.status(response.status);
      response.headers.forEach((value, name) => {
        reply.header(name, value);
      });
      if (!response.body) return reply.send();
      if ((response.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
        return reply.send(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>));
      }
      return reply.send(Buffer.from(await response.arrayBuffer()));
    },
  });

  // --- Servidor de autorização ---------------------------------------------------------------
  const oauthLimit = { config: { rateLimit: { max: options.oauthPerMinute, timeWindow: '1 minute' } } };

  app.post('/oauth/register', oauthLimit, async (request, reply) => {
    let client: Awaited<ReturnType<typeof oauth.register>>;
    try {
      client = await oauth.register(request.body);
    } catch (error) {
      if (error instanceof OAuthError) return sendOAuthError(reply, error);
      throw error;
    }
    return cors(reply).status(201).header('cache-control', 'no-store').send(client);
  });

  /** Valida o pedido e leva à tela de consentimento do console (que pede login, se preciso). */
  app.get('/oauth/authorize', oauthLimit, async (request, reply) => {
    const parsed = authorizeQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return errorPage(reply, parsed.error.issues[0]?.message ?? 'Pedido de autorização inválido.');
    }
    try {
      await oauth.validate(parsed.data);
    } catch (error) {
      // Cliente ou redirecionamento não confiável: nunca redireciona (RFC 6749, 4.1.2.1).
      if (error instanceof OAuthError) return errorPage(reply, error.message);
      throw error;
    }
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) query.set(key, value);
    return reply.header('cache-control', 'no-store').redirect(`/oauth/consent?${query.toString()}`, 302);
  });

  app.post('/oauth/token', oauthLimit, async (request, reply) => {
    let tokens: Awaited<ReturnType<typeof oauth.token>>;
    try {
      tokens = await oauth.token(formOf(request.body));
    } catch (error) {
      if (error instanceof OAuthError) return sendOAuthError(reply, error);
      throw error;
    }
    return cors(reply).header('cache-control', 'no-store').header('pragma', 'no-cache').send(tokens);
  });

  /** RFC 7009: responde 200 mesmo para token desconhecido. */
  app.post('/oauth/revoke', oauthLimit, async (request, reply) => {
    const token = formOf(request.body)['token'];
    if (token) await oauth.revokeToken(token);
    return cors(reply).header('cache-control', 'no-store').status(200).send();
  });

  // --- Tela de consentimento (console) -------------------------------------------------------
  app.get('/console-api/oauth/authorization', async (request) => {
    const session = requireSession(request);
    const query = authorizeQuerySchema.parse(request.query);
    return consoleOAuth(() => oauth.describe({ id: session.user.id, role: session.user.role }, query));
  });
  app.post('/console-api/oauth/authorization', async (request) => {
    const session = requireSession(request);
    const input = approvalSchema.parse(request.body);
    const actor = await userActor(services, session, input.workspace_id, request.ip);
    await ai.ensureEnabled(input.workspace_id);
    return consoleOAuth(() => oauth.approve(actor, input));
  });
  app.post('/console-api/oauth/denial', async (request) => {
    requireSession(request);
    const query = authorizeQuerySchema.parse(request.body);
    return consoleOAuth(() => oauth.deny(query));
  });

  // --- /v1/ai ----------------------------------------------------------------------------------
  const actor = (request: FastifyRequest) => v1Actor(services, request);
  const userOnly = async (request: FastifyRequest) => {
    const resolved = await actor(request);
    if (resolved.kind !== 'user') {
      throw problems.forbidden('ai', 'As conexões de IA pertencem a pessoas, não a chaves de API.');
    }
    return resolved;
  };
  const id = (params: unknown) => idParams.parse(params).id;

  app.get('/v1/ai/settings', async (request) => ai.settings(await actor(request)));
  app.put('/v1/ai/settings', async (request) =>
    ai.updateSettings(await actor(request), aiSettingsUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/ai/settings/api-key', async (request, reply) => {
    await ai.removeKey(await actor(request));
    return reply.status(204).send();
  });
  app.get('/v1/ai/models', async (request) => ai.models(await actor(request)));

  app.get('/v1/ai/connections', async (request) => ({ data: await oauth.grants(await userOnly(request)) }));
  app.delete('/v1/ai/connections/:id', async (request, reply) => {
    await oauth.revokeGrant(await userOnly(request), id(request.params));
    return reply.status(204).send();
  });

  app.get('/v1/ai/conversations', async (request) => ai.conversations(await actor(request)));
  app.post('/v1/ai/conversations', async (request, reply) => {
    const created = await ai.createConversation(
      await actor(request),
      conversationInputSchema.parse(request.body ?? {}),
    );
    return reply.status(201).send(created);
  });
  app.get('/v1/ai/conversations/:id', async (request) => ai.conversation(await actor(request), id(request.params)));
  app.delete('/v1/ai/conversations/:id', async (request, reply) => {
    await ai.removeConversation(await actor(request), id(request.params));
    return reply.status(204).send();
  });
  app.post('/v1/ai/conversations/:id/messages', async (request) =>
    ai.send(await actor(request), id(request.params), assistantMessageSchema.parse(request.body)),
  );

  /** O humano confirma (executa) ou recusa a ação preparada pelo assistente. */
  app.post('/v1/ai/confirmations/:id', async (request) => ai.confirm(await actor(request), id(request.params)));
  app.post('/v1/ai/confirmations/:id/rejection', async (request) =>
    ai.reject(await actor(request), id(request.params)),
  );
}
