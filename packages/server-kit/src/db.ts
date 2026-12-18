/**
 * Peças de banco comuns ao master e ao engine (ADR-0007): pool, migrations no boot com advisory
 * lock, saúde do banco e o armazenamento de nonces da API interna (ADR-0005).
 */
import type { NonceStore } from '@argos/shared/internal-api';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

export function createPool(connectionString: string, max: number, applicationName: string): pg.Pool {
  return new pg.Pool({ connectionString, max, application_name: applicationName });
}

/**
 * Aplica as migrations pendentes da pasta informada. O advisory lock impede que réplicas subindo
 * juntas migrem em paralelo.
 */
export async function runMigrations(pool: pg.Pool, migrationsFolder: string, lockKey: number): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [lockKey]);
    try {
      await migrate(drizzle({ client, casing: 'snake_case' }), { migrationsFolder });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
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

/**
 * Nonces da API interna no Postgres (sobrevive a reinícios). Exige a tabela
 * `internal_request_nonces (nonce text primary key, expires_at timestamptz not null)`.
 */
export class PgNonceStore implements NonceStore {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async remember(nonce: string, expiresAt: Date): Promise<boolean> {
    const result = await this.#pool.query(
      'INSERT INTO internal_request_nonces (nonce, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [nonce, expiresAt],
    );
    return result.rowCount === 1;
  }

  /** Apaga nonces que já não poderiam ser reaproveitados (fora da janela de 5 minutos). */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const result = await this.#pool.query('DELETE FROM internal_request_nonces WHERE expires_at < $1', [now]);
    return result.rowCount ?? 0;
  }
}
