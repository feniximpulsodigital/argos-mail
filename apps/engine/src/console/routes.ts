/**
 * API do console (`/console-api/*`): acesso (senha, código por email, 2FA, ativação, entrada do
 * suporte), sessões, conta (suspensão, exportação LGPD, comunicados, plano e uso) e administração do
 * silo pelo owner (workspaces, membros, 2FA obrigatório, audit log da conta).
 * Recursos de um workspace (contatos, listas, chaves...) ficam na API `/v1`, que o console também usa.
 */
import { brandInputSchema, consoleDomainInputSchema } from '../silo/branding.ts';
import { Readable } from 'node:stream';
import { problems } from '@argos/server-kit';
import type { FastifyInstance, FastifyReply } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { effectivePermissions } from '../access/permissions.ts';
import type { IssuedConsoleSession } from '../auth/service.ts';
import type { Services } from '../context.ts';
import { clientInfo, consoleActor, CONSOLE_COOKIE, requireSession, userActor } from '../http/actor.ts';
import {
  inviteSchema,
  memberUpdateSchema,
  workspaceInputSchema,
  workspaceSettingsSchema,
} from '../workspaces/service.ts';

const idParams = z.object({ id: z.uuid() });
const sixDigits = z
  .string()
  .trim()
  .regex(/^\d{6}$/);

export function registerConsoleRoutes(
  app: FastifyInstance,
  services: Services,
  cookieSecure: boolean,
  credentialsPerMinute = 10,
): void {
  const credentialRateLimit = { config: { rateLimit: { max: credentialsPerMinute, timeWindow: '1 minute' } } };
  const { auth, workspaces } = services;
  const cookieOptions = { httpOnly: true, secure: cookieSecure, sameSite: 'lax' as const, path: '/' };
  const setCookie = (reply: FastifyReply, issued: IssuedConsoleSession) =>
    reply.setCookie(CONSOLE_COOKIE, issued.token, { ...cookieOptions, expires: issued.expiresAt });
  const issuedBody = (issued: IssuedConsoleSession) => ({ user: issued.user, stage: issued.stage, next: issued.next });

  // --- Acesso --------------------------------------------------------------------------------

  app.post('/console-api/activation', credentialRateLimit, async (request, reply) => {
    const body = z.object({ token: z.string().min(20).max(200), password: z.string().max(256) }).parse(request.body);
    const issued = await auth.activate(body.token, body.password, clientInfo(request));
    setCookie(reply, issued);
    return issuedBody(issued);
  });

  /** Entrada por senha ou por código recebido por email. */
  app.post('/console-api/session', credentialRateLimit, async (request, reply) => {
    const body = z
      .object({ email: z.email(), password: z.string().min(1).max(256).optional(), code: sixDigits.optional() })
      .refine((b) => (b.password === undefined) !== (b.code === undefined), 'Informe a senha ou o código.')
      .parse(request.body);
    const issued =
      body.password !== undefined
        ? await auth.login(body.email, body.password, clientInfo(request))
        : await auth.loginWithCode(body.email, body.code ?? '', clientInfo(request));
    setCookie(reply, issued);
    return issuedBody(issued);
  });

  /** Pede o código de acesso por email. Sempre 202 (não revela se o email existe). */
  app.post('/console-api/login-codes', credentialRateLimit, async (request, reply) => {
    const body = z.object({ email: z.email() }).parse(request.body);
    await auth.requestLoginCode(body.email);
    return reply.status(202).send({ ok: true });
  });

  /** Entrada do suporte da plataforma pelo link de uso único gerado no master. */
  app.post('/console-api/support-session', credentialRateLimit, async (request, reply) => {
    const body = z.object({ token: z.string().min(20).max(200) }).parse(request.body);
    const issued = await auth.loginAsSupport(body.token, clientInfo(request));
    setCookie(reply, issued);
    return issuedBody(issued);
  });

  app.get('/console-api/session', async (request) => {
    const session = requireSession(request, { allowPending: true });
    const base = {
      user: session.user,
      stage: session.stage,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt.toISOString(),
      totp_enabled: session.totpEnabled,
      impersonator: session.impersonator
        ? { name: session.impersonator.name, email: session.impersonator.email, reason: session.impersonator.reason }
        : null,
    };
    if (session.stage === 'pending_2fa')
      return { ...base, account: null, workspaces: [], require_totp: true, needs_totp_setup: false };
    const list = await workspaces.listFor(session.user);
    const requireTotp = await auth.requireTotp();
    return {
      ...base,
      account: await services.silo.account(),
      require_totp: requireTotp,
      /** Com 2FA exigido e ainda não configurado, o console leva para a configuração. */
      needs_totp_setup: requireTotp && !session.totpEnabled && !session.impersonator,
      workspaces: await Promise.all(
        list.map(async (w) => {
          const actor = await userActor(services, session, w.id, request.ip);
          return { ...w, permissions: effectivePermissions(actor) };
        }),
      ),
    };
  });

  app.delete('/console-api/session', async (request, reply) => {
    if (request.consoleSession) await auth.logout(request.consoleSession.sessionId);
    reply.clearCookie(CONSOLE_COOKIE, cookieOptions);
    return reply.status(204).send();
  });

  // --- 2FA -----------------------------------------------------------------------------------

  app.post('/console-api/totp/setup', async (request) => {
    const session = requireSession(request, { allowPending: true });
    const { secret, otpauthUri } = await auth.beginTotpSetup(session);
    const qrSvg = await QRCode.toString(otpauthUri, { type: 'svg', margin: 1, width: 220 });
    return { secret, otpauth_uri: otpauthUri, qr_svg: qrSvg };
  });

  /** Código do app autenticador (ou de recuperação). Na sessão pendente, troca o cookie pela sessão ativa. */
  app.post('/console-api/totp/verification', credentialRateLimit, async (request, reply) => {
    const session = requireSession(request, { allowPending: true });
    const body = z
      .object({ code: sixDigits.optional(), recovery_code: z.string().trim().min(6).max(40).optional() })
      .refine((b) => (b.code === undefined) !== (b.recovery_code === undefined), 'Informe o código.')
      .parse(request.body);
    const result = await auth.completeTotp(
      session,
      { code: body.code, recoveryCode: body.recovery_code },
      clientInfo(request),
    );
    if (result.issued) setCookie(reply, result.issued);
    return { ok: true, recovery_codes: result.recoveryCodes };
  });

  app.delete('/console-api/totp', async (request, reply) => {
    const session = requireSession(request);
    const body = z.object({ code: sixDigits }).parse(request.body);
    await auth.disableTotp(session, body.code, clientInfo(request));
    return reply.status(204).send();
  });

  // --- Sessões do próprio usuário --------------------------------------------------------------

  app.get('/console-api/sessions', async (request) => {
    const session = requireSession(request);
    const list = await auth.listSessions(session.user.id);
    return { data: list.map((s) => ({ ...s, current: s.id === session.sessionId })) };
  });

  app.delete('/console-api/sessions/:id', async (request, reply) => {
    const session = requireSession(request);
    const { id } = idParams.parse(request.params);
    await auth.revokeSession(session.user.id, id);
    return reply.status(204).send();
  });

  // --- Conta -----------------------------------------------------------------------------------

  /** Estado da conta: o console mostra a tela de bloqueio quando suspensa. */
  app.get('/console-api/account', async (request) => {
    requireSession(request);
    const suspension = await services.silo.suspension();
    return { suspended: suspension !== null, suspension };
  });

  /** Exportação dos dados da conta pelo owner (LGPD), aberta mesmo com a conta suspensa. */
  app.get('/console-api/data-export', async (request, reply) => {
    const actor = await consoleActor(services, request);
    if (actor.role !== 'owner') throw problems.forbidden('owner', 'Só o owner exporta os dados da conta.');
    const date = services.clock.now().toISOString().slice(0, 10);
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="argos-mail-dados-${date}.json"`)
      .send(Readable.from(services.silo.exportStream(actor)));
  });

  app.get('/console-api/announcements', async (request) => {
    requireSession(request);
    return { data: await services.announcements.active() };
  });

  app.get('/console-api/usage', async (request) => {
    requireSession(request);
    return services.usage.overview();
  });

  /** Cobrança da conta (vem do master): valor, próximas faturas, notas fiscais. Só o owner vê. */
  app.get('/console-api/billing', async (request) => {
    const actor = await consoleActor(services, request);
    if (actor.role !== 'owner') throw problems.forbidden('owner', 'Só o owner vê a cobrança da conta.');
    if (!services.master) return { available: false, summary: null };
    try {
      return { available: true, summary: await services.master.billingSummary() };
    } catch {
      throw problems.serviceUnavailable('Não foi possível consultar a cobrança agora. Tente de novo em instantes.');
    }
  });

  // --- Marca própria e domínio do console (owner) -----------------------------------------------

  /** Marca em vigor: pública (a tela de login já sai com o nome, o logo e as cores do cliente). */
  app.get('/console-api/brand', async () => services.branding.brand());
  app.get('/console-api/brand-settings', async (request) =>
    services.branding.brandSettings(await consoleActor(services, request)),
  );
  app.put('/console-api/brand-settings', async (request) =>
    services.branding.updateBrand(await consoleActor(services, request), brandInputSchema.parse(request.body)),
  );
  app.get('/console-api/console-domain', async (request) =>
    services.branding.consoleDomain(await consoleActor(services, request)),
  );
  app.put('/console-api/console-domain', async (request) =>
    services.branding.setConsoleDomain(
      await consoleActor(services, request),
      consoleDomainInputSchema.parse(request.body),
    ),
  );
  /** Conferir agora (sem esperar a verificação automática). */
  app.post('/console-api/console-domain/checks', async (request) => {
    const actor = await consoleActor(services, request);
    await services.branding.checkConsoleDomain();
    return services.branding.consoleDomain(actor);
  });
  app.delete('/console-api/console-domain', async (request, reply) => {
    await services.branding.removeConsoleDomain(await consoleActor(services, request));
    return reply.status(204).send();
  });

  // --- Administração (owner) -------------------------------------------------------------------

  app.get('/console-api/workspaces', async (request) => {
    const session = requireSession(request);
    return { data: await workspaces.listFor(session.user) };
  });

  app.post('/console-api/workspaces', async (request, reply) => {
    const actor = await consoleActor(services, request);
    const created = await workspaces.create(actor, workspaceInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.patch('/console-api/workspaces/:id', async (request) => {
    const actor = await consoleActor(services, request);
    const { id } = idParams.parse(request.params);
    return workspaces.update(actor, id, workspaceSettingsSchema.parse(request.body));
  });

  app.get('/console-api/members', async (request) => {
    const actor = await consoleActor(services, request);
    return { data: await workspaces.listMembers(actor) };
  });

  app.post('/console-api/members', async (request, reply) => {
    const actor = await consoleActor(services, request);
    const invited = await workspaces.invite(actor, inviteSchema.parse(request.body));
    return reply.status(201).send(invited);
  });

  app.patch('/console-api/members/:id', async (request, reply) => {
    const actor = await consoleActor(services, request);
    const { id } = idParams.parse(request.params);
    await workspaces.updateMember(actor, id, memberUpdateSchema.parse(request.body));
    return reply.status(204).send();
  });

  app.delete('/console-api/members/:id', async (request, reply) => {
    const actor = await consoleActor(services, request);
    const { id } = idParams.parse(request.params);
    await workspaces.disableMember(actor, id);
    return reply.status(204).send();
  });

  app.put('/console-api/security', async (request) => {
    const actor = await consoleActor(services, request);
    const body = z.object({ require_totp: z.boolean() }).parse(request.body);
    await workspaces.setRequireTotp(actor, body.require_totp);
    return { require_totp: body.require_totp };
  });

  /** Audit log da conta inteira (owner); o de um workspace está em `GET /v1/audit-log`. */
  app.get('/console-api/audit-log', async (request) => {
    const actor = await consoleActor(services, request);
    const query = z
      .object({ cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(request.query);
    return services.audit.list(actor, { workspaceId: null, cursor: query.cursor, limit: query.limit });
  });
}
