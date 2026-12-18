import { fileURLToPath } from 'node:url';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;

export function createPool(connectionString: string, max: number): pg.Pool {
  return new pg.Pool({ connectionString, max, application_name: 'argos-engine' });
}

export function createDatabase(pool: pg.Pool): Database {
  return drizzle({ client: pool, schema, casing: 'snake_case' });
}

/**
 * Pasta das migrations geradas pelo drizzle-kit: `apps/engine/drizzle` a partir de `src/db/` e
 * `dist/drizzle` (copiada no build) a partir de `dist/server/db/`.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Chave do advisory lock que impede duas instâncias de migrar o mesmo banco ao mesmo tempo. */
const MIGRATION_LOCK_KEY = 7_120_001;

/**
 * Aplica as migrations pendentes (ADR-0003: o engine migra o próprio banco no boot).
 * Usa um advisory lock para que réplicas subindo juntas não migrem em paralelo.
 */
export async function runMigrations(pool: pg.Pool, migrationsFolder: string = MIGRATIONS_FOLDER): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await migrate(drizzle({ client, casing: 'snake_case' }), { migrationsFolder });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

export interface DatabaseHealth {
  ok: boolean;
  latencyMs: number | null;
  sizeBytes: number | null;
}

export async function checkDatabase(pool: pg.Pool): Promise<DatabaseHealth> {
  const started = performance.now();
  try {
    const result = await pool.query<{ size: string }>('SELECT pg_database_size(current_database())::text AS size');
    const size = result.rows[0]?.size;
    return {
      ok: true,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      sizeBytes: size === undefined ? null : Number(size),
    };
  } catch {
    return { ok: false, latencyMs: null, sizeBytes: null };
  }
}
