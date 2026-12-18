/**
 * Ambiente de integração do master: PostgreSQL 18 real (Testcontainers), services reais e fakes só
 * para o que é externo (orquestrador, engine, AWS, SMTP). A fila executa o provisionamento na hora.
 */
import {
  generateEncryptionKey,
  PgNonceStore,
  SecretBox,
  totpAt,
  base32Decode,
  timeStep,
  createPool,
} from '@argos/server-kit';
import { fixedClock, type ControlledClock } from '@argos/shared/dates';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import { buildMasterApp } from '../app.ts';
import { systemActor } from '../auth/permissions.ts';
import { createServices, type Services } from '../context.ts';
import { createDatabase, migrateMaster, type Database } from '../db/client.ts';
import { MemoryMailer } from '../mail/mailer.ts';
import { FakeAwsProvisioner } from '../provisioning/aws.ts';
import { FakeEngines, FakeOrchestrator } from './fakes.ts';

export interface Harness {
  container: StartedPostgreSqlContainer;
  pool: pg.Pool;
  db: Database;
  clock: ControlledClock;
  secretBox: SecretBox;
  services: Services;
  app: FastifyInstance;
  orchestrator: FakeOrchestrator;
  engines: FakeEngines;
  mailer: MemoryMailer;
  aws: FakeAwsProvisioner;
  /** Execuções enfileiradas e ainda não processadas (com `autoRun` desligado). */
  pendingRuns: string[];
  autoRun: boolean;
  close(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const container = await new PostgreSqlContainer('postgres:18-alpine').start();
  const pool = createPool(container.getConnectionUri(), 10, 'argos-master-test');
  await migrateMaster(pool);
  const db = createDatabase(pool);
  const clock = fixedClock('2026-12-18T12:00:00Z');
  const secretBox = SecretBox.fromKey(generateEncryptionKey());
  const orchestrator = new FakeOrchestrator();
  const engines = new FakeEngines(orchestrator);
  const mailer = new MemoryMailer();
  const aws = new FakeAwsProvisioner();

  const services = createServices({
    db,
    pool,
    clock,
    secretBox,
    sessionTtlHours: 12,
    orchestratorFor: () => orchestrator,
    aws,
    mailer,
    fetch: engines.fetch,
    provisioning: {
      siloBaseDomain: 'argos.test',
      publicScheme: 'https',
      engineImage: 'argos-engine:test',
      masterInternalUrl: 'http://master.test',
      healthTimeoutMs: 200,
      healthPollMs: 20,
    },
  });

  const harness: Harness = {
    container,
    pool,
    db,
    clock,
    secretBox,
    services,
    orchestrator,
    engines,
    mailer,
    aws,
    pendingRuns: [],
    autoRun: true,
    app: undefined as unknown as FastifyInstance,
    async close() {
      await harness.app.close();
      await pool.end();
      await container.stop();
    },
  };
  services.provisioning.setQueue({
    async enqueue(runId) {
      if (harness.autoRun) await services.provisioning.execute(runId);
      else harness.pendingRuns.push(runId);
    },
  });
  harness.app = await buildMasterApp({
    version: '0.1.0-test',
    services,
    db,
    secretBox,
    nonceStore: new PgNonceStore(pool),
    clock,
    cookieSecure: true,
    credentialAttemptsPerMinute: 10_000,
  });
  await services.plans.seed(systemActor('semente'));
  await services.servers.ensureDockerLocal('servidor-de-teste');
  return harness;
}

// ---------------------------------------------------------------------------------------------
// Sessão HTTP de teste (cookie + CSRF), passando pelo login com 2FA de verdade

export interface TestSession {
  cookie: string;
  csrf: string;
  request(method: string, url: string, payload?: unknown): Promise<LightMyRequestResponse>;
}

/** Cabeçalhos de uma sessão recém-criada pelo login (cookie + CSRF devolvido no corpo). */
export function sessionHeaders(response: LightMyRequestResponse): { cookie: string; 'x-argos-csrf': string } {
  return { cookie: cookieFrom(response), 'x-argos-csrf': response.json<{ csrf_token: string }>().csrf_token };
}

export function cookieFrom(response: LightMyRequestResponse): string {
  const cookie = response.cookies.find((c) => c.name === 'argos_master_session');
  if (!cookie) throw new Error(`sem cookie de sessão (status ${String(response.statusCode)}: ${response.body})`);
  return `${cookie.name}=${cookie.value}`;
}

export function currentTotp(secret: string, clock: ControlledClock): string {
  return totpAt(base32Decode(secret), timeStep(clock.now()));
}

/** Cria um usuário e faz o login completo (senha → configurar TOTP → código). */
export async function loginAs(
  harness: Harness,
  user: { email: string; role: 'owner' | 'financeiro' | 'suporte'; password?: string },
): Promise<TestSession & { totpSecret: string; recoveryCodes: string[] }> {
  const password = user.password ?? 'senha-bem-forte-123';
  await harness.services.users.create(systemActor('teste'), {
    email: user.email,
    name: user.email,
    role: user.role,
    password,
  });
  const login = await harness.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: user.email, password },
  });
  const pending = cookieFrom(login);
  const pendingHeaders = { cookie: pending, 'x-argos-csrf': login.json<{ csrf_token: string }>().csrf_token };
  const setup = await harness.app.inject({ method: 'POST', url: '/api/auth/totp/setup', headers: pendingHeaders });
  const { secret } = setup.json<{ secret: string }>();
  const verify = await harness.app.inject({
    method: 'POST',
    url: '/api/auth/totp/verify',
    headers: pendingHeaders,
    payload: { code: currentTotp(secret, harness.clock) },
  });
  const cookie = cookieFrom(verify);
  const csrf = verify.json<{ csrf_token: string }>().csrf_token;
  return {
    cookie,
    csrf,
    totpSecret: secret,
    recoveryCodes: verify.json<{ recovery_codes: string[] }>().recovery_codes,
    request: (method, url, payload) =>
      harness.app.inject({
        method: method as 'GET',
        url,
        headers: { cookie, 'x-argos-csrf': csrf },
        ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
      }),
  };
}

export const SAMPLE_TENANT = {
  legal_name: 'Acme Comércio Ltda',
  display_name: 'Acme',
  document: '11.222.333/0001-81',
  address: {
    postal_code: '01310-100',
    street: 'Avenida Paulista',
    number: '1000',
    district: 'Bela Vista',
    city: 'São Paulo',
    state: 'SP',
  },
  contact_name: 'Maria Silva',
  contact_email: 'Maria@Acme.com.br',
  billing_email: 'financeiro@acme.com.br',
} as const;
