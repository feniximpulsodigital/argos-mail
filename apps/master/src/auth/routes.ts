import { problems } from '@argos/server-kit';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import {
  clearSessionCookie,
  requestInfo,
  requireActor,
  requirePendingSession,
  setSessionCookie,
} from '../http/session.ts';
import type { AuthService } from './service.ts';

const loginBody = z.object({ email: z.email(), password: z.string().min(1).max(256) });
const secondFactorBody = z.union([
  z.object({ code: z.string().regex(/^\d{6}$/) }),
  z.object({ recovery_code: z.string().min(8).max(32) }),
]);

export interface AuthRouteOptions {
  cookieSecure: boolean;
  /** Tentativas por minuto e por IP nas rotas de credencial (o bloqueio por usuário fica no AuthService). */
  credentialAttemptsPerMinute: number;
}

export function registerAuthRoutes(app: FastifyInstance, auth: AuthService, options: AuthRouteOptions): void {
  const { cookieSecure } = options;
  const credentialRateLimit = {
    config: { rateLimit: { max: options.credentialAttemptsPerMinute, timeWindow: '1 minute' } },
  };

  app.post('/api/auth/login', credentialRateLimit, async (request, reply) => {
    const body = loginBody.parse(request.body);
    const issued = await auth.login(body.email, body.password, requestInfo(request));
    setSessionCookie(reply, issued, cookieSecure);
    return { next: issued.next, csrf_token: issued.csrfToken };
  });

  app.post('/api/auth/totp/setup', credentialRateLimit, async (request) => {
    const session = requirePendingSession(request);
    const { secret, otpauthUri } = await auth.beginTotpSetup(session);
    const qrSvg = await QRCode.toString(otpauthUri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret, otpauth_uri: otpauthUri, qr_svg: qrSvg };
  });

  app.post('/api/auth/totp/verify', credentialRateLimit, async (request, reply) => {
    const session = requirePendingSession(request);
    const body = secondFactorBody.parse(request.body);
    const issued = await auth.completeSecondFactor(
      session,
      'code' in body ? { code: body.code } : { recoveryCode: body.recovery_code },
      requestInfo(request),
    );
    setSessionCookie(reply, issued, cookieSecure);
    return { recovery_codes: issued.recoveryCodes, csrf_token: issued.csrfToken };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.session) await auth.logout(request.session, requestInfo(request));
    clearSessionCookie(reply, cookieSecure);
    return reply.status(204).send();
  });

  /** Estado da sessão para o painel: quem está logado, em que etapa e o token CSRF. */
  app.get('/api/auth/session', (request) => {
    const session = request.session;
    if (!session) throw problems.unauthorized('Sem sessão.');
    return {
      stage: session.stage,
      totp_enabled: session.totpEnabled,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt.toISOString(),
      user: session.user,
    };
  });

  app.get('/api/auth/sessions', async (request) => {
    const { session } = requireActor(request);
    const rows = await auth.listSessions(session.user.id);
    return {
      data: rows.map((row) => ({
        id: row.id,
        current: row.id === session.sessionId,
        ip: row.ip,
        user_agent: row.userAgent,
        created_at: row.createdAt.toISOString(),
        last_seen_at: row.lastSeenAt.toISOString(),
        expires_at: row.expiresAt.toISOString(),
      })),
    };
  });

  app.delete('/api/auth/sessions/:id', async (request, reply) => {
    const { session } = requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    await auth.revokeSession(session, id, requestInfo(request));
    return reply.status(204).send();
  });
}
