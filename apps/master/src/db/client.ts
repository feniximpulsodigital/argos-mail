import { fileURLToPath } from 'node:url';
import { runMigrations } from '@argos/server-kit';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;
/** O banco ou uma transação aberta nele (mesma API de consulta). */
export type DbExecutor = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export function createDatabase(pool: pg.Pool): Database {
  return drizzle({ client: pool, schema, casing: 'snake_case' });
}

/** `apps/master/drizzle` a partir de `src/db/` e `dist/drizzle` a partir de `dist/server/db/`. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

const MASTER_MIGRATION_LOCK = 7_120_002;

export function migrateMaster(pool: pg.Pool): Promise<void> {
  return runMigrations(pool, MIGRATIONS_FOLDER, MASTER_MIGRATION_LOCK);
}
