import { createPool } from '@argos/server-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startEngineHarness, type EngineHarness } from '../testing/harness.ts';

/**
 * Ensaio de backup e restauração de um silo (critério da Fase 10): `pg_dump -Fc` do banco do silo,
 * restauração num banco novo com `pg_restore` e conferência linha a linha da contagem de cada tabela.
 * Os comandos são os mesmos do runbook (`docs/runbooks/producao-easypanel.md`, seção "Restauração").
 */
const CONTACTS = 200_000;

let h: EngineHarness;
let workspaceId: string;

beforeAll(async () => {
  h = await startEngineHarness();
  workspaceId = (await h.setupOwner()).workspaceId;
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function exec(command: string[]): Promise<string> {
  const result = await h.container.exec(command);
  if (result.exitCode !== 0) throw new Error(`${command.join(' ')}: ${result.output}`);
  return result.output;
}

async function tableCounts(connectionString: string): Promise<Record<string, number>> {
  const pool = createPool(connectionString, 2, 'argos-restore-drill');
  try {
    const tables = await pool.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
    );
    const counts: Record<string, number> = {};
    for (const { name } of tables.rows) {
      const row = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${name}`);
      counts[name] = Number(row.rows[0]?.n ?? 0);
    }
    return counts;
  } finally {
    await pool.end();
  }
}

describe('backup e restauração de um silo', () => {
  it(`restaura um silo com ${CONTACTS.toLocaleString('pt-BR')} contatos e confere cada tabela`, async () => {
    await h.pool.query(
      `INSERT INTO contacts (id, workspace_id, email, first_name, custom)
       SELECT gen_random_uuid(), $1, 'contato' || i || '@restauracao.test', 'Contato ' || i,
              jsonb_build_object('plano', CASE WHEN i % 3 = 0 THEN 'ouro' ELSE 'prata' END)
         FROM generate_series(1, ${String(CONTACTS)}) AS i`,
      [workspaceId],
    );
    const user = h.container.getUsername();
    const source = h.container.getDatabase();

    const dumpStarted = performance.now();
    await exec(['pg_dump', '-U', user, '-d', source, '-Fc', '-Z', '6', '-f', '/tmp/silo.dump']);
    const dumpSeconds = (performance.now() - dumpStarted) / 1000;
    const size = Number((await exec(['stat', '-c', '%s', '/tmp/silo.dump'])).trim());

    const restoreStarted = performance.now();
    await exec(['createdb', '-U', user, 'silo_restaurado']);
    await exec(['pg_restore', '-U', user, '-d', 'silo_restaurado', '--no-owner', '-j', '2', '/tmp/silo.dump']);
    const restoreSeconds = (performance.now() - restoreStarted) / 1000;

    const original = await tableCounts(h.container.getConnectionUri());
    const restoredUri = h.container.getConnectionUri().replace(new RegExp(`/${source}$`), '/silo_restaurado');
    const restored = await tableCounts(restoredUri);
    expect(Object.keys(restored).length).toBeGreaterThan(30);
    expect(restored).toEqual(original);
    expect(restored['public.contacts']).toBe(CONTACTS);
    expect(restored['drizzle.__drizzle_migrations']).toBeGreaterThan(0);

    process.stdout.write(
      `\n[medição] backup de ${CONTACTS.toLocaleString('pt-BR')} contatos: dump ${dumpSeconds.toFixed(1)} s ` +
        `(${(size / 1024 / 1024).toFixed(1)} MB), restauração ${restoreSeconds.toFixed(1)} s\n`,
    );
  }, 300_000);
});
