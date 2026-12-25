/**
 * Servidor de autorização OAuth 2.1 do MCP (especificação de autorização do MCP 2026-07-28): o
 * engine é ao mesmo tempo o servidor de recurso (`/mcp`) e o de autorização. Metadados do recurso
 * protegido (RFC 9728) e do servidor (RFC 8414), registro dinâmico (RFC 7591) e documento de
 * metadados de cliente (client_id = URL), código com PKCE S256 obrigatório, `resource` (RFC 8707)
 * conferido, `iss` na resposta (RFC 9207), token de acesso curto e refresh com rotação.
 *
 * O usuário entra no console, escolhe o workspace e as permissões; o token nunca dá mais do que o
 * usuário tem naquele workspace, e cada chamada recalcula isso.
 */
import { createHash } from 'node:crypto';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../access/audit.ts';
import { ALL_PERMISSIONS, can, type Permission, type UserActor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { oauthClients, oauthCodes, oauthGrants, users } from '../db/schema.ts';
import { getOutboundJson, type OutboundPolicy } from '../security/outbound.ts';
import type { WorkspacesService } from '../workspaces/service.ts';

export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 30 * 86_400_000;
const CODE_TTL_MS = 5 * 60_000;
const CLIENT_METADATA_TTL_MS = 24 * 3_600_000;
export const ACCESS_TOKEN_PREFIX = 'amo_';
const REFRESH_TOKEN_PREFIX = 'amr_';

/** Erro do protocolo OAuth (resposta `{ error, error_description }`, RFC 6749). */
export class OAuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, description: string, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

const PERMISSION_SET = new Set<string>(ALL_PERMISSIONS);

export const authorizeQuerySchema = z.object({
  response_type: z.literal('code', { error: 'Só response_type=code é aceito.' }),
  client_id: z.string().trim().min(1).max(2000),
  redirect_uri: z.string().trim().min(1).max(2000),
  code_challenge: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/, 'code_challenge inválido.'),
  code_challenge_method: z.literal('S256', { error: 'PKCE com S256 é obrigatório.' }),
  state: z.string().max(2000).optional(),
  scope: z.string().max(4000).optional(),
  resource: z.string().max(2000).optional(),
});
export type AuthorizeQuery = z.infer<typeof authorizeQuerySchema>;

export const approvalSchema = authorizeQuerySchema.extend({
  workspace_id: z.uuid(),
  permissions: z.array(z.string()).max(ALL_PERMISSIONS.length),
});

export const registrationSchema = z.object({
  redirect_uris: z.array(z.string().trim().min(1).max(2000)).min(1).max(10),
  client_name: z.string().trim().min(1).max(120).optional(),
  token_endpoint_auth_method: z.string().max(60).optional(),
  grant_types: z.array(z.string().max(60)).max(5).optional(),
  response_types: z.array(z.string().max(60)).max(5).optional(),
});

const clientMetadataSchema = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().trim().min(1).max(2000)).min(1).max(10),
});

/** Redirecionamento aceito: https, http só em loopback, ou esquema próprio de aplicativo. */
export function validRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return (
    /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
    !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:'].includes(url.protocol)
  );
}

/** Escopos pedidos → permissões conhecidas (desconhecidos são ignorados). */
export function scopesToPermissions(scope: string | undefined): Permission[] {
  if (!scope) return [];
  return [...new Set(scope.split(/\s+/).filter((item) => PERMISSION_SET.has(item)))].sort() as Permission[];
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

interface OAuthDeps {
  db: Database;
  clock: Clock;
  publicUrl: string;
  outbound: OutboundPolicy;
  workspaces: WorkspacesService;
}

interface IssuedTokens {
  access: string;
  refresh: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

export interface ClientInfo {
  clientId: string;
  name: string;
  redirectUris: string[];
  metadataUrl: string | null;
}

export class OAuthService {
  readonly #deps: OAuthDeps;

  constructor(deps: OAuthDeps) {
    this.#deps = deps;
  }

  get issuer(): string {
    return this.#deps.publicUrl;
  }

  /** URI canônica do servidor MCP (o `resource` dos tokens). */
  get resource(): string {
    return `${this.#deps.publicUrl}/mcp`;
  }

  get resourceMetadataUrl(): string {
    return `${this.#deps.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  }

  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [...ALL_PERMISSIONS],
      bearer_methods_supported: ['header'],
      resource_name: 'Argos Mail',
    };
  }

  authorizationServerMetadata() {
    const base = this.#deps.publicUrl;
    return {
      issuer: this.issuer,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      scopes_supported: [...ALL_PERMISSIONS],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** Registro dinâmico (RFC 7591): só clientes públicos, com PKCE. */
  async register(body: unknown) {
    const parsed = registrationSchema.safeParse(body);
    if (!parsed.success) throw new OAuthError('invalid_client_metadata', 'Metadados do cliente inválidos.');
    const input = parsed.data;
    const invalid = input.redirect_uris.find((uri) => !validRedirectUri(uri));
    if (invalid) throw new OAuthError('invalid_redirect_uri', `URI de redirecionamento não permitida: ${invalid}`);
    if (input.token_endpoint_auth_method && input.token_endpoint_auth_method !== 'none') {
      throw new OAuthError('invalid_client_metadata', 'Só clientes públicos (token_endpoint_auth_method=none).');
    }
    const clientId = `argos-${generateToken(18)}`;
    const now = this.#deps.clock.now();
    const name = input.client_name ?? 'Cliente MCP';
    await this.#deps.db.insert(oauthClients).values({
      id: uuidv7(),
      clientId,
      name,
      redirectUris: input.redirect_uris,
      metadataUrl: null,
      createdAt: now,
      refreshedAt: now,
    });
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: name,
      redirect_uris: input.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  /** Cliente registrado ou, se o client_id for uma URL https, o documento de metadados dela. */
  async client(clientId: string): Promise<ClientInfo> {
    const [row] = await this.#deps.db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId));
    const isUrl = clientId.startsWith('https://');
    const fresh =
      row &&
      (!row.metadataUrl || this.#deps.clock.now().getTime() - row.refreshedAt.getTime() < CLIENT_METADATA_TTL_MS);
    if (row && fresh) {
      return { clientId: row.clientId, name: row.name, redirectUris: row.redirectUris, metadataUrl: row.metadataUrl };
    }
    if (!isUrl) throw new OAuthError('invalid_client', 'Cliente OAuth desconhecido.');
    let document: unknown;
    try {
      document = await getOutboundJson(clientId, { policy: this.#deps.outbound, timeoutMs: 5000, maxBytes: 16_384 });
    } catch {
      throw new OAuthError('invalid_client', 'Não foi possível ler o documento de metadados do cliente.');
    }
    const parsed = clientMetadataSchema.safeParse(document);
    if (!parsed.success || parsed.data.client_id !== clientId) {
      throw new OAuthError('invalid_client', 'Documento de metadados do cliente inválido.');
    }
    const redirectUris = parsed.data.redirect_uris.filter(validRedirectUri);
    if (redirectUris.length === 0)
      throw new OAuthError('invalid_client', 'O cliente não tem URI de redirecionamento válida.');
    const name = parsed.data.client_name ?? new URL(clientId).hostname;
    const now = this.#deps.clock.now();
    await this.#deps.db
      .insert(oauthClients)
      .values({ id: uuidv7(), clientId, name, redirectUris, metadataUrl: clientId, createdAt: now, refreshedAt: now })
      .onConflictDoUpdate({ target: oauthClients.clientId, set: { name, redirectUris, refreshedAt: now } });
    return { clientId, name, redirectUris, metadataUrl: clientId };
  }

  /**
   * Confere o pedido de autorização antes de qualquer redirecionamento: cliente conhecido, URI de
   * retorno registrada e recurso deste servidor. Erro aqui nunca redireciona.
   */
  async validate(query: AuthorizeQuery): Promise<ClientInfo> {
    const client = await this.client(query.client_id);
    if (!client.redirectUris.includes(query.redirect_uri)) {
      throw new OAuthError('invalid_request', 'redirect_uri não registrada para este cliente.');
    }
    if (query.resource !== undefined && !this.#sameResource(query.resource)) {
      throw new OAuthError('invalid_target', 'O recurso pedido não é este servidor MCP.');
    }
    return client;
  }

  #sameResource(resource: string): boolean {
    const normalize = (value: string) => value.replace(/\/+$/, '').toLowerCase();
    return [this.resource, this.issuer].map(normalize).includes(normalize(resource));
  }

  /** Dados da tela de consentimento: cliente, permissões pedidas e workspaces do usuário. */
  async describe(user: { id: string; role: 'owner' | 'member' }, query: AuthorizeQuery) {
    const client = await this.validate(query);
    const workspaces = await this.#deps.workspaces.listFor(user);
    return {
      client: { client_id: client.clientId, name: client.name, redirect_host: new URL(query.redirect_uri).host },
      requested_permissions: scopesToPermissions(query.scope),
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        permissions: user.role === 'owner' ? [...ALL_PERMISSIONS] : workspace.permissions,
      })),
    };
  }

  #redirect(query: AuthorizeQuery, params: Record<string, string>): string {
    const url = new URL(query.redirect_uri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (query.state !== undefined) url.searchParams.set('state', query.state);
    url.searchParams.set('iss', this.issuer);
    return url.toString();
  }

  /** O usuário aprovou: código de uso único, preso ao cliente, ao PKCE, ao recurso e às permissões. */
  async approve(actor: UserActor, input: z.infer<typeof approvalSchema>): Promise<{ redirect_to: string }> {
    const client = await this.validate(input);
    const effective = await this.#effective(actor.userId, actor.role, input.workspace_id);
    if (!effective) throw problems.forbidden('workspace', 'Você não tem acesso a este workspace.');
    const permissions = input.permissions.filter(
      (permission): permission is Permission =>
        PERMISSION_SET.has(permission) && effective.has(permission as Permission),
    );
    if (permissions.length === 0) throw problems.unprocessable('Escolha ao menos uma permissão.');
    const code = generateToken(32);
    await this.#deps.db.insert(oauthCodes).values({
      codeHash: hashToken(code),
      clientId: client.clientId,
      userId: actor.userId,
      workspaceId: input.workspace_id,
      permissions: [...new Set(permissions)].sort(),
      redirectUri: input.redirect_uri,
      codeChallenge: input.code_challenge,
      resource: this.resource,
      expiresAt: new Date(this.#deps.clock.now().getTime() + CODE_TTL_MS),
    });
    await recordAudit(this.#deps.db, actor, {
      action: 'ai.mcp_authorized',
      workspaceId: input.workspace_id,
      targetType: 'oauth_client',
      details: { client: client.name, client_id: client.clientId, permissions },
    });
    return { redirect_to: this.#redirect(input, { code }) };
  }

  async deny(query: AuthorizeQuery): Promise<{ redirect_to: string }> {
    await this.validate(query);
    return { redirect_to: this.#redirect(query, { error: 'access_denied' }) };
  }

  /** Permissões efetivas do usuário no workspace (owner: todas); nulo = sem acesso. */
  async #effective(userId: string, role: 'owner' | 'member', workspaceId: string): Promise<Set<Permission> | null> {
    if (role === 'owner') return (await this.#deps.workspaces.exists(workspaceId)) ? new Set(ALL_PERMISSIONS) : null;
    const granted = await this.#deps.workspaces.membership(userId, workspaceId);
    if (!granted) return null;
    const probe: UserActor = {
      kind: 'user',
      userId,
      email: '',
      name: '',
      role: 'member',
      workspaceId,
      permissions: new Set(granted),
      ip: null,
      impersonator: null,
    };
    return new Set(ALL_PERMISSIONS.filter((permission) => can(probe, permission)));
  }

  /** Endpoint de token: troca de código (com PKCE) e renovação com rotação do refresh. */
  async token(form: Record<string, string | undefined>) {
    const grantType = form['grant_type'];
    if (grantType === 'authorization_code') return this.#exchangeCode(form);
    if (grantType === 'refresh_token') return this.#refresh(form);
    throw new OAuthError('unsupported_grant_type', 'Use authorization_code ou refresh_token.');
  }

  async #exchangeCode(form: Record<string, string | undefined>) {
    const code = form['code'];
    const verifier = form['code_verifier'];
    const clientId = form['client_id'];
    if (!code || !verifier || !clientId || !form['redirect_uri']) {
      throw new OAuthError('invalid_request', 'Faltam code, code_verifier, client_id ou redirect_uri.');
    }
    if (form['resource'] !== undefined && !this.#sameResource(form['resource'])) {
      throw new OAuthError('invalid_target', 'O recurso pedido não é este servidor MCP.');
    }
    const now = this.#deps.clock.now();
    const row = await this.#deps.db.transaction(async (tx) => {
      const [found] = await tx
        .select()
        .from(oauthCodes)
        .where(eq(oauthCodes.codeHash, hashToken(code)))
        .for('update');
      if (!found || found.usedAt || found.expiresAt.getTime() <= now.getTime()) return null;
      await tx.update(oauthCodes).set({ usedAt: now }).where(eq(oauthCodes.codeHash, found.codeHash));
      return found;
    });
    if (!row) throw new OAuthError('invalid_grant', 'Código inválido, expirado ou já usado.');
    if (row.clientId !== clientId || row.redirectUri !== form['redirect_uri']) {
      throw new OAuthError('invalid_grant', 'O código não pertence a este cliente ou redirect_uri.');
    }
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || pkceChallenge(verifier) !== row.codeChallenge) {
      throw new OAuthError('invalid_grant', 'code_verifier não confere (PKCE).');
    }
    const client = await this.client(clientId);
    const tokens = this.#newTokens(now);
    await this.#deps.db.insert(oauthGrants).values({
      id: uuidv7(),
      clientId,
      clientName: client.name,
      userId: row.userId,
      workspaceId: row.workspaceId,
      permissions: row.permissions,
      resource: row.resource,
      accessHash: hashToken(tokens.access),
      accessExpiresAt: tokens.accessExpiresAt,
      refreshHash: hashToken(tokens.refresh),
      refreshExpiresAt: tokens.refreshExpiresAt,
      createdAt: now,
    });
    return this.#tokenResponse(tokens, row.permissions);
  }

  async #refresh(form: Record<string, string | undefined>) {
    const refresh = form['refresh_token'];
    const clientId = form['client_id'];
    if (!refresh || !clientId) throw new OAuthError('invalid_request', 'Faltam refresh_token ou client_id.');
    const now = this.#deps.clock.now();
    const tokens = this.#newTokens(now);
    const [row] = await this.#deps.db
      .update(oauthGrants)
      .set({
        accessHash: hashToken(tokens.access),
        accessExpiresAt: tokens.accessExpiresAt,
        refreshHash: hashToken(tokens.refresh),
        refreshExpiresAt: tokens.refreshExpiresAt,
      })
      .where(
        and(
          eq(oauthGrants.refreshHash, hashToken(refresh)),
          eq(oauthGrants.clientId, clientId),
          isNull(oauthGrants.revokedAt),
          gt(oauthGrants.refreshExpiresAt, now),
        ),
      )
      .returning();
    if (!row) {
      throw new OAuthError('invalid_grant', 'Refresh token inválido, expirado ou revogado.');
    }
    return this.#tokenResponse(tokens, row.permissions);
  }

  #newTokens(now: Date): IssuedTokens {
    return {
      access: `${ACCESS_TOKEN_PREFIX}${generateToken(32)}`,
      refresh: `${REFRESH_TOKEN_PREFIX}${generateToken(32)}`,
      accessExpiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_MS),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
    };
  }

  #tokenResponse(tokens: IssuedTokens, permissions: readonly string[]) {
    return {
      access_token: tokens.access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: tokens.refresh,
      scope: permissions.join(' '),
    };
  }

  /** Revogação (RFC 7009): aceita o token de acesso ou o refresh; desconhecido não é erro. */
  async revokeToken(token: string): Promise<void> {
    const hash = hashToken(token);
    const now = this.#deps.clock.now();
    await this.#deps.db.update(oauthGrants).set({ revokedAt: now }).where(eq(oauthGrants.accessHash, hash));
    await this.#deps.db.update(oauthGrants).set({ revokedAt: now }).where(eq(oauthGrants.refreshHash, hash));
  }

  /**
   * Token de acesso → ator do usuário no workspace, com as permissões do token limitadas ao que o
   * usuário tem agora (permissão retirada depois da conexão também vale para a IA).
   */
  async resolveAccess(token: string, ip: string | null): Promise<UserActor | null> {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
    const now = this.#deps.clock.now();
    const [row] = await this.#deps.db
      .select({ grant: oauthGrants, user: users })
      .from(oauthGrants)
      .innerJoin(users, eq(users.id, oauthGrants.userId))
      .where(and(eq(oauthGrants.accessHash, hashToken(token)), isNull(oauthGrants.revokedAt)));
    if (!row || row.grant.accessExpiresAt.getTime() <= now.getTime() || row.user.disabledAt) return null;
    if (!this.#sameResource(row.grant.resource)) return null;
    const effective = await this.#effective(row.user.id, row.user.role, row.grant.workspaceId);
    if (!effective) return null;
    const permissions = new Set(
      row.grant.permissions.filter((permission): permission is Permission => effective.has(permission as Permission)),
    );
    if (!row.grant.lastUsedAt || now.getTime() - row.grant.lastUsedAt.getTime() > 60_000) {
      await this.#deps.db.update(oauthGrants).set({ lastUsedAt: now }).where(eq(oauthGrants.id, row.grant.id));
    }
    return {
      kind: 'user',
      userId: row.user.id,
      email: row.user.email,
      name: row.user.name,
      // O escopo do token vale até para o owner: a IA nunca recebe mais do que foi concedido.
      role: 'member',
      workspaceId: row.grant.workspaceId,
      permissions,
      ip,
      impersonator: null,
      via: `MCP (${row.grant.clientName})`,
    };
  }

  /** Conexões de IA do usuário neste workspace (página "Conectar sua IA"). */
  async grants(actor: UserActor) {
    if (!actor.workspaceId) return [];
    const rows = await this.#deps.db
      .select()
      .from(oauthGrants)
      .where(
        and(
          eq(oauthGrants.userId, actor.userId),
          eq(oauthGrants.workspaceId, actor.workspaceId),
          isNull(oauthGrants.revokedAt),
        ),
      )
      .orderBy(desc(oauthGrants.createdAt));
    return rows.map((row) => ({
      id: row.id,
      client_name: row.clientName,
      permissions: row.permissions,
      created_at: row.createdAt.toISOString(),
      last_used_at: row.lastUsedAt?.toISOString() ?? null,
    }));
  }

  async revokeGrant(actor: UserActor, id: string): Promise<void> {
    const [row] = await this.#deps.db
      .update(oauthGrants)
      .set({ revokedAt: this.#deps.clock.now() })
      .where(and(eq(oauthGrants.id, id), eq(oauthGrants.userId, actor.userId), isNull(oauthGrants.revokedAt)))
      .returning({ id: oauthGrants.id, clientName: oauthGrants.clientName });
    if (!row) throw problems.notFound('Conexão não encontrada.');
    await recordAudit(this.#deps.db, actor, {
      action: 'ai.mcp_revoked',
      targetType: 'oauth_grant',
      targetId: row.id,
      details: { client: row.clientName },
    });
  }
}
