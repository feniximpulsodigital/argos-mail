import { fileURLToPath } from 'node:url';
import { runMigrations } from '@argos/server-kit';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;
export type DbExecutor = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export function createDatabase(pool: pg.Pool): Database {
  return drizzle({ client: pool, schema, casing: 'snake_case' });
}

/**
 * Pasta das migrations geradas pelo drizzle-kit: `apps/engine/drizzle` a partir de `src/db/` e
 * `dist/drizzle` (copiada no build) a partir de `dist/server/db/`.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

const ENGINE_MIGRATION_LOCK = 7_120_001;

/** Aplica as migrations do engine (ADR-0003: o engine migra o próprio banco no boot). */
export function migrateEngine(pool: pg.Pool): Promise<void> {
  return runMigrations(pool, MIGRATIONS_FOLDER, ENGINE_MIGRATION_LOCK);
}
