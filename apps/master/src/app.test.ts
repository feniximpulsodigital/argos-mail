import { createPool, generateEncryptionKey, PgNonceStore, SecretBox } from '@argos/server-kit';
import { systemClock } from '@argos/shared/dates';
import { describe, expect, it } from 'vitest';
import { buildMasterApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createServices } from './context.ts';
import { createDatabase } from './db/client.ts';
import { MemoryMailer } from './mail/mailer.ts';
import { FakeAwsProvisioner } from './provisioning/aws.ts';
import { FakeOrchestrator } from './testing/fakes.ts';

/** App sem banco de verdade: o pool só conecta na primeira consulta, e estas rotas não consultam. */
async function appWithoutDatabase() {
  const pool = createPool('postgres://ninguem:nada@127.0.0.1:1/inexistente', 1, 'test');
  const db = createDatabase(pool);
  const secretBox = SecretBox.fromKey(generateEncryptionKey());
  const services = createServices({
    db,
    pool,
    clock: systemClock,
    secretBox,
    sessionTtlHours: 12,
    orchestratorFor: () => new FakeOrchestrator(),
    aws: new FakeAwsProvisioner(),
    mailer: new MemoryMailer(),
    provisioning: {
      siloBaseDomain: 'argos.test',
      publicScheme: 'https',
      engineImage: 'x',
      masterInternalUrl: 'http://master.test',
      healthTimeoutMs: 1,
      healthPollMs: 1,
    },
  });
  const app = await buildMasterApp({
    version: '0.1.0-test',
    services,
    db,
    secretBox,
    nonceStore: new PgNonceStore(pool),
    clock: systemClock,
    cookieSecure: true,
  });
  return { app, close: async () => Promise.all([app.close(), pool.end()]) };
}

describe('servidor do master', () => {
  it('responde /health', async () => {
    const { app, close } = await appWithoutDatabase();
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', version: '0.1.0-test' });
    await close();
  });

  it('responde 404 em problem+json para rotas de API inexistentes', async () => {
    const { app, close } = await appWithoutDatabase();
    const response = await app.inject({ method: 'GET', url: '/api/nao-existe' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await close();
  });

  it('sem cookie, o painel responde 401 e erro de validação responde 422', async () => {
    const { app, close } = await appWithoutDatabase();
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/tenants' });
    expect(unauthenticated.statusCode).toBe(401);
    const invalid = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'não é email' } });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json()).toMatchObject({ title: 'Dados inválidos', errors: expect.any(Array) as unknown });
    await close();
  });
});

const BASE_ENV = {
  DATABASE_URL: 'postgres://argos:argos@localhost:5432/argos_master',
  MASTER_ENCRYPTION_KEY: generateEncryptionKey(),
};

describe('loadConfig', () => {
  it('usa a porta 4000 por padrão e recusa porta inválida', () => {
    expect(loadConfig(BASE_ENV).PORT).toBe(4000);
    expect(() => loadConfig({ ...BASE_ENV, PORT: '0' })).toThrow(/PORT/);
  });

  it('exige banco e chave de criptografia', () => {
    expect(() => loadConfig({})).toThrow(
      /DATABASE_URL[\s\S]*MASTER_ENCRYPTION_KEY|MASTER_ENCRYPTION_KEY[\s\S]*DATABASE_URL/,
    );
  });

  it('cookie Secure por padrão só em produção', () => {
    expect(loadConfig({ ...BASE_ENV, NODE_ENV: 'production' }).COOKIE_SECURE).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NODE_ENV: 'development' }).COOKIE_SECURE).toBe(false);
    expect(loadConfig({ ...BASE_ENV, NODE_ENV: 'development', COOKIE_SECURE: 'true' }).COOKIE_SECURE).toBe(true);
  });
});
