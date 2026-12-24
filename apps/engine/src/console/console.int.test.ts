import { bootstrapResponseSchema } from '@argos/shared/internal-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootstrapBody,
  cookieFrom,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  startEngineHarness,
  tokenFromUrl,
  type EngineHarness,
} from '../testing/harness.ts';

let h: EngineHarness;

beforeAll(async () => {
  h = await startEngineHarness();
}, 120_000);

afterAll(async () => {
  await h.close();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  h.publicApp.inject({ method: 'POST', url, payload: payload as Record<string, unknown>, headers });

describe('bootstrap e primeiro acesso', () => {
  let firstToken = '';

  it('o bootstrap cria o owner e o workspace padrão e devolve o link (token no fragmento)', async () => {
    const response = await h.signed('POST', '/internal/bootstrap', bootstrapBody());
    expect(response.statusCode, response.body).toBe(200);
    const result = bootstrapResponseSchema.parse(response.json());
    expect(result.already_bootstrapped).toBe(false);
    expect(result.activation_url).toMatch(/^https:\/\/cliente\.argos\.test\/activate#token=/);
    firstToken = tokenFromUrl(result.activation_url);
    const owners = await h.pool.query("SELECT email, role, password_hash FROM users WHERE role = 'owner'");
    expect(owners.rows).toEqual([{ email: OWNER_EMAIL, role: 'owner', password_hash: null }]);
    const ws = await h.pool.query('SELECT name FROM workspaces');
    expect(ws.rows).toEqual([{ name: 'Principal' }]);
  });

  it('repetir o bootstrap é idempotente e troca o link (o anterior deixa de valer)', async () => {
    const again = bootstrapResponseSchema.parse(
      (await h.signed('POST', '/internal/bootstrap', bootstrapBody())).json(),
    );
    expect(again.already_bootstrapped).toBe(true);
    expect((await h.pool.query('SELECT count(*)::int AS n FROM workspaces')).rows[0]).toEqual({ n: 1 });
    const old = await post('/console-api/activation', { token: firstToken, password: OWNER_PASSWORD });
    expect(old.statusCode).toBe(422);
    firstToken = tokenFromUrl(again.activation_url);
  });

  it('recusa bootstrap com outro owner ou sem assinatura', async () => {
    expect(
      (await h.signed('POST', '/internal/bootstrap', bootstrapBody({ email: 'outra@cliente.test' }))).statusCode,
    ).toBe(409);
    const unsigned = await h.internal.inject({ method: 'POST', url: '/internal/bootstrap', payload: bootstrapBody() });
    expect(unsigned.statusCode).toBe(401);
  });

  it('ativa, entra, vê a sessão com o workspace e todas as permissões, e sai', async () => {
    expect((await post('/console-api/activation', { token: firstToken, password: 'curta' })).statusCode).toBe(422);
    const activation = await post('/console-api/activation', { token: firstToken, password: OWNER_PASSWORD });
    expect(activation.statusCode).toBe(200);
    expect(activation.json()).toMatchObject({ stage: 'active', next: 'done' });
    expect(activation.cookies[0]).toMatchObject({
      name: 'argos_session',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });
    expect(
      (await post('/console-api/activation', { token: firstToken, password: 'outra-senha-forte-123' })).statusCode,
    ).toBe(422);

    expect((await post('/console-api/session', { email: OWNER_EMAIL, password: 'senha-errada-123' })).statusCode).toBe(
      401,
    );
    const login = await post('/console-api/session', { email: 'DONO@cliente.test', password: OWNER_PASSWORD });
    expect(login.statusCode).toBe(200);
    const cookie = cookieFrom(login);
    const session = await h.publicApp.inject({ method: 'GET', url: '/console-api/session', headers: { cookie } });
    const body = session.json<{ csrf_token: string; workspaces: { name: string; permissions: string[] }[] }>();
    expect(session.json()).toMatchObject({ user: { email: OWNER_EMAIL, role: 'owner' }, account: { slug: 'cliente' } });
    expect(body.workspaces).toHaveLength(1);
    expect(body.workspaces[0]?.permissions).toContain('settings.write');

    expect(
      (await h.publicApp.inject({ method: 'DELETE', url: '/console-api/session', headers: { cookie } })).statusCode,
    ).toBe(403);
    const logout = await h.publicApp.inject({
      method: 'DELETE',
      url: '/console-api/session',
      headers: { cookie, 'x-argos-csrf': body.csrf_token },
    });
    expect(logout.statusCode).toBe(204);
    expect(
      (await h.publicApp.inject({ method: 'GET', url: '/console-api/session', headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it('depois de ativado, o bootstrap aponta para o login', async () => {
    const result = bootstrapResponseSchema.parse(
      (await h.signed('POST', '/internal/bootstrap', bootstrapBody())).json(),
    );
    expect(result.activation_url).toBe('https://cliente.argos.test/login');
  });
});

describe('código por email, bloqueio e 2FA', () => {
  it('entra com o código de 6 dígitos enviado por email (sem revelar se o email existe)', async () => {
    expect((await post('/console-api/login-codes', { email: 'ninguem@cliente.test' })).statusCode).toBe(202);
    expect(h.mailer.sent).toHaveLength(0);
    expect((await post('/console-api/login-codes', { email: OWNER_EMAIL })).statusCode).toBe(202);
    const mail = h.mailer.sent.at(-1);
    const code = /(\d{6})/.exec(mail?.subject ?? '')?.[1] ?? '';
    expect(mail?.to).toBe(OWNER_EMAIL);
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await post('/console-api/session', { email: OWNER_EMAIL, code: wrong })).statusCode).toBe(401);
    const ok = await post('/console-api/session', { email: OWNER_EMAIL, code });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await post('/console-api/session', { email: OWNER_EMAIL, code })).statusCode).toBe(401);
  });

  it('ativa o 2FA: QR code, códigos de recuperação e, no próximo login, a etapa do código', async () => {
    const owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD);
    const setup = await owner.request({ method: 'POST', url: '/console-api/totp/setup' });
    expect(setup.statusCode).toBe(200);
    const { secret, qr_svg: svg } = setup.json<{ secret: string; qr_svg: string }>();
    expect(svg).toContain('<svg');
    const verify = await owner.request({
      method: 'POST',
      url: '/console-api/totp/verification',
      payload: { code: h.totp(secret) },
    });
    expect(verify.statusCode, verify.body).toBe(200);
    const codes = verify.json<{ recovery_codes: string[] }>().recovery_codes;
    expect(codes).toHaveLength(10);

    const first = await post('/console-api/session', { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(first.json()).toMatchObject({ stage: 'pending_2fa', next: 'totp_verify' });
    const pendingCookie = cookieFrom(first);
    const blocked = await h.publicApp.inject({
      method: 'GET',
      url: '/v1/contacts',
      headers: { cookie: pendingCookie, 'x-argos-workspace': owner.workspaceId },
    });
    expect(blocked.statusCode).toBe(401);
    const pending = await h.client(pendingCookie);
    const second = await pending.request({
      method: 'POST',
      url: '/console-api/totp/verification',
      payload: { code: h.totp(secret) },
    });
    expect(second.statusCode, second.body).toBe(200);
    const active = await h.client(cookieFrom(second), owner.workspaceId);
    expect((await active.request({ method: 'GET', url: '/v1/contacts' })).statusCode).toBe(200);
    const stale = await h.publicApp.inject({
      method: 'GET',
      url: '/console-api/session',
      headers: { cookie: pendingCookie },
    });
    expect(stale.statusCode).toBe(401);

    // Código de recuperação: vale uma vez.
    const third = await h.client(
      cookieFrom(await post('/console-api/session', { email: OWNER_EMAIL, password: OWNER_PASSWORD })),
    );
    const recovery = await third.request({
      method: 'POST',
      url: '/console-api/totp/verification',
      payload: { recovery_code: codes[0] },
    });
    expect(recovery.statusCode).toBe(200);
    const fourth = await h.client(
      cookieFrom(await post('/console-api/session', { email: OWNER_EMAIL, password: OWNER_PASSWORD })),
    );
    const reuse = await fourth.request({
      method: 'POST',
      url: '/console-api/totp/verification',
      payload: { recovery_code: codes[0] },
    });
    expect(reuse.statusCode).toBe(401);

    // Desliga o 2FA de volta (para os próximos testes).
    const fifth = await fourth.request({
      method: 'POST',
      url: '/console-api/totp/verification',
      payload: { code: h.totp(secret) },
    });
    const on = await h.client(cookieFrom(fifth));
    const off = await on.request({ method: 'DELETE', url: '/console-api/totp', payload: { code: h.totp(secret) } });
    expect(off.statusCode, off.body).toBe(204);
  });

  it('bloqueia por 15 minutos depois de 5 senhas erradas', async () => {
    for (let i = 0; i < 5; i++)
      await post('/console-api/session', { email: OWNER_EMAIL, password: `errada-${String(i)}-xyz` });
    const locked = await post('/console-api/session', { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(locked.statusCode).toBe(429);
    h.clock.advanceMs(16 * 60_000);
    expect((await post('/console-api/session', { email: OWNER_EMAIL, password: OWNER_PASSWORD })).statusCode).toBe(200);
  });
});

describe('suporte da plataforma (impersonação)', () => {
  it('o master gera um link de uso único; a sessão leva o operador e tudo vai para o audit log', async () => {
    const created = await h.signed('POST', '/internal/support-session', {
      operator: { id: '0190a000-0000-7000-8000-0000000000dd', name: 'Ana Suporte', email: 'ana@argosmail.com.br' },
      reason: 'Chamado #42: importação travada',
      ttl_seconds: 900,
    });
    expect(created.statusCode, created.body).toBe(200);
    const { login_url: url } = created.json<{ login_url: string }>();
    expect(url).toMatch(/^https:\/\/cliente\.argos\.test\/suporte#token=/);
    const token = tokenFromUrl(url);

    const entry = await post('/console-api/support-session', { token });
    expect(entry.statusCode, entry.body).toBe(200);
    expect((await post('/console-api/support-session', { token })).statusCode).toBe(401);
    const support = await h.client(cookieFrom(entry));
    const session = await support.request({ method: 'GET', url: '/console-api/session' });
    expect(session.json()).toMatchObject({
      impersonator: { name: 'Ana Suporte', reason: 'Chamado #42: importação travada' },
    });

    const list = await support.request({ method: 'POST', url: '/v1/lists', payload: { name: 'Criada pelo suporte' } });
    expect(list.statusCode).toBe(201);
    const audit = await support.request({ method: 'GET', url: '/v1/audit-log' });
    const entries = audit.json<{ data: { action: string; impersonator: string | null }[] }>().data;
    expect(entries.find((e) => e.action === 'lists.create')?.impersonator).toContain('Ana Suporte');
    const all = await support.request({ method: 'GET', url: '/console-api/audit-log' });
    expect(all.json<{ data: { action: string }[] }>().data.map((e) => e.action)).toContain('support.session_started');

    // A sessão de suporte dura no máximo 15 minutos.
    h.clock.advanceMs(16 * 60_000);
    expect((await support.request({ method: 'GET', url: '/console-api/session' })).statusCode).toBe(401);
  });
});

describe('comunicados, uso e saúde pela API interna', () => {
  it('o master troca os comunicados; o console mostra os vigentes', async () => {
    const now = h.clock.now();
    const response = await h.signed('POST', '/internal/announcements', {
      announcements: [
        {
          id: '0190a000-0000-7000-8000-0000000000e1',
          title: 'Manutenção programada',
          body: 'Domingo, das 2h às 3h.',
          severity: 'warning',
          starts_at: new Date(now.getTime() - 60_000).toISOString(),
          ends_at: null,
        },
        {
          id: '0190a000-0000-7000-8000-0000000000e2',
          title: 'Futuro',
          body: 'Ainda não começou.',
          severity: 'info',
          starts_at: new Date(now.getTime() + 86_400_000).toISOString(),
          ends_at: null,
        },
      ],
    });
    expect(response.statusCode, response.body).toBe(200);
    const owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD);
    const list = await owner.request({ method: 'GET', url: '/console-api/announcements' });
    expect(list.json<{ data: { title: string }[] }>().data.map((a) => a.title)).toEqual(['Manutenção programada']);
  });

  it('GET /internal/usage devolve o uso diário e a saúde lista as filas', async () => {
    const today = h.clock.now().toISOString().slice(0, 10);
    const usage = await h.signed('GET', `/internal/usage?from=${today}&to=${today}`);
    expect(usage.statusCode, usage.body).toBe(200);
    expect(usage.json()).toMatchObject({ days: [{ date: today, workspaces: 1, members: 1 }] });
    const health = await h.signed('GET', '/internal/health');
    expect(health.json<{ queues: { name: string }[] }>().queues.map((q) => q.name)).toContain('contact-import');
  });
});

describe('suspensão por falta de pagamento (seção 4.4)', () => {
  const invoice = {
    amount_cents: 14_700,
    due_date: '2027-01-18',
    invoice_url: 'https://asaas.test/i/pay_1',
    pix_copy_paste: '00020126...',
  };

  it('suspender bloqueia a API (402); estado da conta e exportações (LGPD) continuam', async () => {
    const owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD);
    const contact = await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'lgpd@x.test' } });
    const contactId = contact.json<{ id: string }>().id;

    const response = await h.signed('POST', '/internal/suspend', {
      level: 'billing',
      reason: 'Fatura em atraso',
      open_invoice: invoice,
    });
    expect(response.statusCode, response.body).toBe(200);
    h.clock.advanceMs(10_000);

    const api = await owner.request({ method: 'GET', url: '/v1/contacts' });
    expect(api.statusCode).toBe(402);
    expect(api.headers['content-type']).toContain('application/problem+json');
    expect(api.json<{ detail: string }>().detail).toContain('suspensa');

    const account = await owner.request({ method: 'GET', url: '/console-api/account' });
    expect(account.json()).toMatchObject({
      suspended: true,
      suspension: { reason: 'Fatura em atraso', open_invoice: invoice },
    });
    const exported = await owner.request({ method: 'GET', url: '/console-api/data-export' });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-disposition']).toContain('attachment');
    const data = exported.json<{ users: { email: string }[]; workspaces: { contacts: { email: string }[] }[] }>();
    expect(data.users.map((u) => u.email)).toEqual([OWNER_EMAIL]);
    expect(data.workspaces[0]?.contacts.map((c) => c.email)).toContain('lgpd@x.test');
    const one = await owner.request({ method: 'GET', url: `/v1/contacts/${contactId}/export` });
    expect(one.statusCode, one.body).toBe(200);

    expect((await h.signed('GET', '/internal/health')).json<{ suspended: boolean }>().suspended).toBe(true);
  });

  it('reativar libera na hora; limites novos ficam gravados', async () => {
    expect((await h.signed('POST', '/internal/resume', { reason: 'Pagamento confirmado' })).statusCode).toBe(200);
    const owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD);
    expect((await owner.request({ method: 'GET', url: '/v1/contacts' })).statusCode).toBe(200);
    const limits = {
      ...bootstrapBody().settings,
      plan: { id: '0190a000-0000-7000-8000-0000000000cc', name: 'Profissional' },
    };
    expect((await h.signed('PUT', '/internal/limits', limits)).statusCode).toBe(200);
    expect((await h.services.silo.limits())?.plan.name).toBe('Profissional');
    expect((await h.signed('PUT', '/internal/limits', { plan: { id: 'x' } })).statusCode).toBe(422);
  });
});
