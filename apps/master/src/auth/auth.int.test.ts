import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieFrom, currentTotp, loginAs, sessionHeaders, startHarness, type Harness } from '../testing/harness.ts';
import { systemActor } from './permissions.ts';
import { MAX_FAILED_LOGINS } from './service.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(async () => {
  await h.close();
});

async function passwordStep(email: string, password: string) {
  return h.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
}

describe('login do master com 2FA obrigatório', () => {
  it('login sem 2FA é impossível: a sessão pendente não acessa nada do painel', async () => {
    await h.services.users.create(systemActor('teste'), {
      email: 'sem2fa@argos.test',
      name: 'Sem 2FA',
      role: 'owner',
      password: 'senha-bem-forte-123',
    });
    const login = await passwordStep('sem2fa@argos.test', 'senha-bem-forte-123');
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ next: 'totp_setup' });
    const cookie = cookieFrom(login);
    expect(login.cookies[0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });

    for (const url of ['/api/tenants', '/api/plans', '/api/users', '/api/servers', '/api/alerts', '/api/dashboard']) {
      const response = await h.app.inject({ method: 'GET', url, headers: { cookie } });
      expect(response.statusCode, url).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    }
    const session = await h.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } });
    expect(session.json()).toMatchObject({ stage: 'pending_2fa', totp_enabled: false });
  });

  it('código errado não completa o login; o código certo ativa o 2FA e troca a sessão', async () => {
    await h.services.users.create(systemActor('teste'), {
      email: 'novo@argos.test',
      name: 'Novo',
      role: 'owner',
      password: 'senha-bem-forte-123',
    });
    const pendingHeaders = sessionHeaders(await passwordStep('novo@argos.test', 'senha-bem-forte-123'));
    const pending = pendingHeaders.cookie;
    const setup = await h.app.inject({ method: 'POST', url: '/api/auth/totp/setup', headers: pendingHeaders });
    const body = setup.json<{ secret: string; otpauth_uri: string; qr_svg: string }>();
    expect(body.otpauth_uri).toMatch(/^otpauth:\/\/totp\//);
    expect(body.qr_svg).toContain('<svg');

    const wrong = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: pendingHeaders,
      payload: { code: '000000' === currentTotp(body.secret, h.clock) ? '111111' : '000000' },
    });
    expect(wrong.statusCode).toBe(401);

    const ok = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: pendingHeaders,
      payload: { code: currentTotp(body.secret, h.clock) },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ recovery_codes: string[] }>().recovery_codes).toHaveLength(10);
    const active = cookieFrom(ok);
    expect(active).not.toBe(pending);

    // A sessão pendente foi revogada; a nova funciona.
    const old = await h.app.inject({ method: 'GET', url: '/api/plans', headers: { cookie: pending } });
    expect(old.statusCode).toBe(401);
    const plans = await h.app.inject({ method: 'GET', url: '/api/plans', headers: { cookie: active } });
    expect(plans.statusCode).toBe(200);
  });

  it('o mesmo código TOTP não serve duas vezes (replay)', async () => {
    const owner = await loginAs(h, { email: 'replay@argos.test', role: 'owner' });
    const pending = sessionHeaders(await passwordStep('replay@argos.test', 'senha-bem-forte-123'));
    const reuse = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: pending,
      payload: { code: currentTotp(owner.totpSecret, h.clock) },
    });
    expect(reuse.statusCode).toBe(401);
    h.clock.advanceMs(30_000);
    const next = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: pending,
      payload: { code: currentTotp(owner.totpSecret, h.clock) },
    });
    expect(next.statusCode).toBe(200);
  });

  it('código de recuperação entra uma única vez', async () => {
    const owner = await loginAs(h, { email: 'recupera@argos.test', role: 'owner' });
    const [code] = owner.recoveryCodes;
    const first = sessionHeaders(await passwordStep('recupera@argos.test', 'senha-bem-forte-123'));
    const used = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: first,
      payload: { recovery_code: code },
    });
    expect(used.statusCode).toBe(200);
    const second = sessionHeaders(await passwordStep('recupera@argos.test', 'senha-bem-forte-123'));
    const again = await h.app.inject({
      method: 'POST',
      url: '/api/auth/totp/verify',
      headers: second,
      payload: { recovery_code: code },
    });
    expect(again.statusCode).toBe(401);
  });

  it('bloqueia o usuário depois de várias senhas erradas e não revela emails', async () => {
    await h.services.users.create(systemActor('teste'), {
      email: 'bloqueio@argos.test',
      name: 'Bloqueio',
      role: 'suporte',
      password: 'senha-bem-forte-123',
    });
    const unknown = await passwordStep('ninguem@argos.test', 'qualquer-coisa-123');
    const wrong = await passwordStep('bloqueio@argos.test', 'senha-errada-123456');
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json<{ detail: string }>().detail).toBe(wrong.json<{ detail: string }>().detail);

    for (let i = 1; i < MAX_FAILED_LOGINS; i++) await passwordStep('bloqueio@argos.test', 'senha-errada-123456');
    const locked = await passwordStep('bloqueio@argos.test', 'senha-bem-forte-123');
    expect(locked.statusCode).toBe(429);
    h.clock.advanceMs(16 * 60_000);
    const unlocked = await passwordStep('bloqueio@argos.test', 'senha-bem-forte-123');
    expect(unlocked.statusCode).toBe(200);
  });
});

describe('rate limit nas rotas de credencial', () => {
  it('passa a responder 429 depois do limite por IP', async () => {
    const { buildMasterApp } = await import('../app.ts');
    const { PgNonceStore } = await import('@argos/server-kit');
    const app = await buildMasterApp({
      version: 'test',
      services: h.services,
      db: h.db,
      secretBox: h.secretBox,
      nonceStore: new PgNonceStore(h.pool),
      clock: h.clock,
      cookieSecure: true,
      credentialAttemptsPerMinute: 3,
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'ninguem@argos.test', password: 'x' },
      });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
    await app.close();
  });
});

describe('sessão, CSRF e papéis', () => {
  it('exige o cabeçalho CSRF em requisições que alteram estado', async () => {
    const owner = await loginAs(h, { email: 'csrf@argos.test', role: 'owner' });
    const without = await h.app.inject({
      method: 'POST',
      url: '/api/plans/00000000-0000-7000-8000-000000000000/duplicate',
      headers: { cookie: owner.cookie },
    });
    expect(without.statusCode).toBe(403);
    expect(without.json()).toMatchObject({ required_permission: 'csrf' });
  });

  it('suporte é somente leitura: 403 com required_permission e tentativa no audit log', async () => {
    const support = await loginAs(h, { email: 'suporte@argos.test', role: 'suporte' });
    const list = await support.request('GET', '/api/plans');
    expect(list.statusCode).toBe(200);
    const [plan] = list.json<{ data: { id: string }[] }>().data;
    const attempt = await support.request('PUT', `/api/plans/${plan?.id ?? ''}/price`, {
      monthly_cents: 1,
      yearly_cents: 1,
    });
    expect(attempt.statusCode).toBe(403);
    expect(attempt.json()).toMatchObject({ required_permission: 'plans.write' });
    const denied = await h.pool.query(
      "SELECT action, allowed FROM audit_log WHERE actor_label = 'suporte@argos.test' AND allowed = false",
    );
    expect(denied.rows).toContainEqual({ action: 'plans.change_price', allowed: false });
  });

  it('lista e revoga sessões; logout derruba a sessão atual', async () => {
    const owner = await loginAs(h, { email: 'sessoes@argos.test', role: 'owner' });
    const list = await owner.request('GET', '/api/auth/sessions');
    const sessions = list.json<{ data: { id: string; current: boolean }[] }>().data;
    expect(sessions.some((s) => s.current)).toBe(true);
    const logout = await owner.request('POST', '/api/auth/logout');
    expect(logout.statusCode).toBe(204);
    const after = await owner.request('GET', '/api/plans');
    expect(after.statusCode).toBe(401);
  });
});

describe('audit log', () => {
  it('é somente inclusão: UPDATE, DELETE e TRUNCATE falham no banco', async () => {
    const count = await h.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log');
    expect(count.rows[0]?.n).toBeGreaterThan(0);
    await expect(h.pool.query("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/somente inclusão/);
    await expect(h.pool.query('DELETE FROM audit_log')).rejects.toThrow(/somente inclusão/);
    await expect(h.pool.query('TRUNCATE audit_log')).rejects.toThrow(/somente inclusão/);
  });
});
