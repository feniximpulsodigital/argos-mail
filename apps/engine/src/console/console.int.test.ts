import { checkDatabase, createPool, PgNonceStore } from '@argos/server-kit';
import { fixedClock, systemClock } from '@argos/shared/dates';
import { bootstrapResponseSchema, signRequest, type BootstrapBody } from '@argos/shared/internal-api';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, migrateEngine } from '../db/client.ts';
import { buildInternalApp } from '../internal/internal-app.ts';
import { buildPublicApp } from '../public-app.ts';
import { SiloService } from '../silo/bootstrap.ts';
import { ConsoleAuthService } from './auth-service.ts';

const SECRET = 'segredo-interno-de-teste-com-32-caracteres';
const TENANT_ID = '0190a000-0000-7000-8000-0000000000aa';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let internal: FastifyInstance;
let publicApp: FastifyInstance;
let silo: SiloService;
const siloClock = fixedClock(new Date());

const body = (email = 'Dono@Cliente.test'): BootstrapBody => ({
  tenant: { id: TENANT_ID, slug: 'cliente', display_name: 'Cliente' },
  owner: { email, name: 'Dona do Cliente' },
  settings: {
    plan: { id: '0190a000-0000-7000-8000-0000000000bb', name: 'Essencial' },
    limits: {
      contacts: 3000,
      emails_per_month: 30000,
      workspaces: 1,
      members: 2,
      active_automations: 3,
      sending_domains: 1,
      webhook_endpoints: 1,
      message_retention_days: 30,
      file_storage_mb: 1024,
    },
    features: {
      ab_testing: false,
      custom_console_domain: false,
      white_label: false,
      priority_support: false,
      powered_by_badge: true,
      ai_enabled: true,
    },
    overage_enabled: true,
    sending_rate_per_second: 5,
  },
});

async function signed(method: 'POST' | 'PUT' | 'GET', path: string, payload?: unknown) {
  const json = payload === undefined ? '' : JSON.stringify(payload);
  const headers = signRequest(SECRET, { method, pathWithQuery: path, body: json });
  return internal.inject({
    method,
    url: path,
    headers: { ...headers, ...(json ? { 'content-type': 'application/json' } : {}) },
    ...(json ? { payload: json } : {}),
  });
}

async function bootstrap(payload: BootstrapBody) {
  return signed('POST', '/internal/bootstrap', payload);
}

function tokenFrom(activationUrl: string): string {
  return new URLSearchParams(new URL(activationUrl).hash.slice(1)).get('token') ?? '';
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:18-alpine').start();
  pool = createPool(container.getConnectionUri(), 5, 'argos-engine-test');
  await migrateEngine(pool);
  const db = createDatabase(pool);
  // Relógio controlado: o cache da suspensão (5 s) não atrapalha os testes.
  silo = new SiloService(db, siloClock, 'https://cliente.argos.test');
  internal = buildInternalApp({
    version: 'test',
    secrets: [SECRET],
    nonceStore: new PgNonceStore(pool),
    checkDatabase: () => checkDatabase(pool),
    bootstrap: (payload) => silo.bootstrap(payload),
    silo,
    clock: fixedClock(new Date()),
  });
  publicApp = await buildPublicApp({
    version: 'test',
    console: { auth: new ConsoleAuthService(db, systemClock, 24), cookieSecure: true },
    account: silo,
  });
}, 120_000);

afterAll(async () => {
  await Promise.all([internal.close(), publicApp.close()]);
  await pool.end();
  await container.stop();
});

describe('bootstrap e primeiro acesso ao console', () => {
  let firstToken = '';

  it('o bootstrap cria o owner e devolve o link de ativação (token no fragmento)', async () => {
    const response = await bootstrap(body());
    expect(response.statusCode).toBe(200);
    const result = bootstrapResponseSchema.parse(response.json());
    expect(result.already_bootstrapped).toBe(false);
    expect(result.activation_url).toMatch(/^https:\/\/cliente\.argos\.test\/activate#token=/);
    firstToken = tokenFrom(result.activation_url);
    const owners = await pool.query("SELECT email, role, password_hash FROM users WHERE role = 'owner'");
    expect(owners.rows).toEqual([{ email: 'dono@cliente.test', role: 'owner', password_hash: null }]);
  });

  it('repetir o bootstrap é idempotente e troca o link (o anterior deixa de valer)', async () => {
    const again = bootstrapResponseSchema.parse((await bootstrap(body())).json());
    expect(again.already_bootstrapped).toBe(true);
    const users = await pool.query('SELECT count(*)::int AS n FROM users');
    expect(users.rows[0]).toEqual({ n: 1 });

    const old = await publicApp.inject({
      method: 'POST',
      url: '/console-api/activation',
      payload: { token: firstToken, password: 'senha-forte-do-cliente' },
    });
    expect(old.statusCode).toBe(422);
    firstToken = tokenFrom(again.activation_url);
  });

  it('recusa bootstrap com outro owner ou sem assinatura', async () => {
    expect((await bootstrap(body('outra@cliente.test'))).statusCode).toBe(409);
    const unsigned = await internal.inject({ method: 'POST', url: '/internal/bootstrap', payload: body() });
    expect(unsigned.statusCode).toBe(401);
  });

  it('ativa a conta, entra, consulta a sessão e sai; o link não serve duas vezes', async () => {
    const weak = await publicApp.inject({
      method: 'POST',
      url: '/console-api/activation',
      payload: { token: firstToken, password: 'curta' },
    });
    expect(weak.statusCode).toBe(422);

    const activation = await publicApp.inject({
      method: 'POST',
      url: '/console-api/activation',
      payload: { token: firstToken, password: 'senha-forte-do-cliente' },
    });
    expect(activation.statusCode).toBe(200);
    expect(activation.cookies[0]).toMatchObject({
      name: 'argos_session',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });

    const reuse = await publicApp.inject({
      method: 'POST',
      url: '/console-api/activation',
      payload: { token: firstToken, password: 'outra-senha-forte-123' },
    });
    expect(reuse.statusCode).toBe(422);

    const wrong = await publicApp.inject({
      method: 'POST',
      url: '/console-api/session',
      payload: { email: 'dono@cliente.test', password: 'senha-errada-123' },
    });
    expect(wrong.statusCode).toBe(401);

    const login = await publicApp.inject({
      method: 'POST',
      url: '/console-api/session',
      payload: { email: 'DONO@cliente.test', password: 'senha-forte-do-cliente' },
    });
    expect(login.statusCode).toBe(200);
    const cookie = `argos_session=${login.cookies[0]?.value ?? ''}`;
    const session = await publicApp.inject({ method: 'GET', url: '/console-api/session', headers: { cookie } });
    expect(session.json()).toMatchObject({
      user: { email: 'dono@cliente.test', role: 'owner', name: 'Dona do Cliente' },
    });
    const csrf = session.json<{ csrf_token: string }>().csrf_token;

    const noCsrf = await publicApp.inject({ method: 'DELETE', url: '/console-api/session', headers: { cookie } });
    expect(noCsrf.statusCode).toBe(403);
    const logout = await publicApp.inject({
      method: 'DELETE',
      url: '/console-api/session',
      headers: { cookie, 'x-argos-csrf': csrf },
    });
    expect(logout.statusCode).toBe(204);
    const after = await publicApp.inject({ method: 'GET', url: '/console-api/session', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('depois de ativado, o bootstrap aponta para o login', async () => {
    const result = bootstrapResponseSchema.parse((await bootstrap(body())).json());
    expect(result.activation_url).toBe('https://cliente.argos.test/login');
  });
});

describe('suspensão por falta de pagamento (seção 4.4)', () => {
  const invoice = {
    amount_cents: 14_700,
    due_date: '2027-01-18',
    invoice_url: 'https://asaas.test/i/pay_1',
    pix_copy_paste: '00020126...',
  };

  async function ownerCookie(): Promise<string> {
    const login = await publicApp.inject({
      method: 'POST',
      url: '/console-api/session',
      payload: { email: 'dono@cliente.test', password: 'senha-forte-do-cliente' },
    });
    return `argos_session=${login.cookies[0]?.value ?? ''}`;
  }

  it('suspender bloqueia a API (402) e mostra a fatura no estado da conta; exportação continua', async () => {
    const response = await signed('POST', '/internal/suspend', {
      level: 'billing',
      reason: 'Fatura em atraso',
      open_invoice: invoice,
    });
    expect(response.statusCode, response.body).toBe(200);
    siloClock.advanceMs(10_000);

    const api = await publicApp.inject({ method: 'GET', url: '/v1/contacts' });
    expect(api.statusCode).toBe(402);
    expect(api.headers['content-type']).toContain('application/problem+json');
    expect(api.json<{ detail: string }>().detail).toContain('suspensa');

    const cookie = await ownerCookie();
    const account = await publicApp.inject({ method: 'GET', url: '/console-api/account', headers: { cookie } });
    expect(account.json()).toMatchObject({
      suspended: true,
      suspension: { reason: 'Fatura em atraso', open_invoice: invoice },
    });
    const exported = await publicApp.inject({ method: 'GET', url: '/console-api/data-export', headers: { cookie } });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-disposition']).toContain('attachment');
    expect(exported.json<{ users: { email: string }[] }>().users.map((u) => u.email)).toEqual(['dono@cliente.test']);

    const health = await signed('GET', '/internal/health');
    expect(health.json<{ suspended: boolean }>().suspended).toBe(true);
  });

  it('reativar libera na hora; limites novos ficam gravados', async () => {
    expect((await signed('POST', '/internal/resume', { reason: 'Pagamento confirmado' })).statusCode).toBe(200);
    const api = await publicApp.inject({ method: 'GET', url: '/v1/contacts' });
    expect(api.statusCode).toBe(404);

    const limits = { ...body().settings, plan: { id: '0190a000-0000-7000-8000-0000000000cc', name: 'Profissional' } };
    expect((await signed('PUT', '/internal/limits', limits)).statusCode).toBe(200);
    expect((await silo.limits())?.plan.name).toBe('Profissional');
    const invalid = await signed('PUT', '/internal/limits', { plan: { id: 'x' } });
    expect(invalid.statusCode).toBe(422);
  });
});
