import { fixedClock } from '@argos/shared/dates';
import { healthResponseSchema, signRequest } from '@argos/shared/internal-api';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildInternalApp } from '../internal/internal-app.ts';
import { PgNonceStore } from '../internal/pg-nonce-store.ts';
import { checkDatabase, createDatabase, createPool, runMigrations, type Database } from './client.ts';

const SECRET = 'segredo-interno-de-teste-com-32-caracteres';
let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:18-alpine').start();
  pool = createPool(container.getConnectionUri(), 5);
  db = createDatabase(pool);
});

afterAll(async () => {
  await pool.end();
  await container.stop();
});

describe('banco do engine (PostgreSQL real)', () => {
  it('aplica as migrations e é idempotente, inclusive em paralelo', async () => {
    await Promise.all([runMigrations(pool), runMigrations(pool), runMigrations(pool)]);
    await runMigrations(pool);
    const tables = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    expect(tables.rows.map((row) => row.table_name)).toContain('internal_request_nonces');
  });

  it('guarda nonces e recusa repetição', async () => {
    const store = new PgNonceStore(db);
    const expiresAt = new Date(Date.now() + 60_000);
    await expect(store.remember('nonce-integracao-0001', expiresAt)).resolves.toBe(true);
    await expect(store.remember('nonce-integracao-0001', expiresAt)).resolves.toBe(false);
    await expect(store.remember('nonce-integracao-0002', expiresAt)).resolves.toBe(true);
  });

  it('apaga só os nonces expirados', async () => {
    const store = new PgNonceStore(db);
    await store.remember('nonce-expirado-00001', new Date('2026-01-01T00:00:00Z'));
    await store.remember('nonce-valido-0000001', new Date('2099-01-01T00:00:00Z'));
    const purged = await store.purgeExpired(new Date('2026-06-01T00:00:00Z'));
    expect(purged).toBeGreaterThanOrEqual(1);
    await expect(store.remember('nonce-valido-0000001', new Date('2099-01-01T00:00:00Z'))).resolves.toBe(false);
  });

  it('responde /internal/health com o tamanho real do banco e recusa replay', async () => {
    const clock = fixedClock(new Date());
    const app = buildInternalApp({
      version: '0.1.0-int',
      secrets: [SECRET],
      nonceStore: new PgNonceStore(db),
      checkDatabase: () => checkDatabase(pool),
      clock,
    });
    const headers = signRequest(SECRET, { method: 'GET', pathWithQuery: '/internal/health' }, { now: clock.now() });

    const response = await app.inject({ method: 'GET', url: '/internal/health', headers });
    expect(response.statusCode).toBe(200);
    const health = healthResponseSchema.parse(response.json());
    expect(health.status).toBe('ok');
    expect(health.database.size_bytes).toBeGreaterThan(0);

    const replay = await app.inject({ method: 'GET', url: '/internal/health', headers });
    expect(replay.statusCode).toBe(401);
    await app.close();
  });
});
