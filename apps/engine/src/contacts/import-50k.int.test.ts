import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';

/** Importação medida de 50 mil linhas (critério da Fase 4): tempo real com PostgreSQL de verdade. */
const ROWS = 50_000;

let h: EngineHarness;
let owner: ConsoleClient;

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
}, 120_000);

afterAll(async () => {
  await h.close();
});

describe('importação grande', () => {
  it(`importa ${ROWS.toLocaleString('pt-BR')} linhas com lista e campo personalizado`, async () => {
    await owner.request({
      method: 'POST',
      url: '/v1/custom-fields',
      payload: { key: 'cidade_natal', label: 'Cidade natal', type: 'text' },
    });
    const list = await owner.request({ method: 'POST', url: '/v1/lists', payload: { name: 'Base importada' } });
    const listId = list.json<{ id: string }>().id;
    const lines = ['email,nome,sobrenome,cidade_natal'];
    for (let i = 0; i < ROWS; i++)
      lines.push(
        `pessoa${String(i)}@exemplo.test,Pessoa ${String(i)},"Silva, ${String(i % 97)}",Cidade ${String(i % 500)}`,
      );
    const csv = `${lines.join('\n')}\n`;

    const started = performance.now();
    const upload = await owner.request({
      method: 'POST',
      url: '/v1/contact-imports?filename=50k.csv',
      payload: csv,
      headers: { 'content-type': 'text/csv' },
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const { id, suggested_mapping: mapping } = upload.json<{ id: string; suggested_mapping: Record<string, string> }>();
    const run = await owner.request({
      method: 'PUT',
      url: `/v1/contact-imports/${id}/mapping`,
      payload: { columns: mapping, list_ids: [listId] },
    });
    expect(run.statusCode, run.body).toBe(202);
    const elapsed = performance.now() - started;

    const report = (await owner.request({ method: 'GET', url: `/v1/contact-imports/${id}` })).json<{
      status: string;
      created: number;
      errors_count: number;
    }>();
    expect(report).toMatchObject({ status: 'completed', created: ROWS, errors_count: 0 });
    const subs = await h.pool.query(
      "SELECT count(*)::int AS n FROM subscriptions WHERE list_id = $1 AND status = 'active'",
      [listId],
    );
    expect(subs.rows[0]).toEqual({ n: ROWS });
    const sample = await h.services.contacts.findByEmail(owner.workspaceId, 'pessoa49999@exemplo.test');
    expect(sample).toMatchObject({
      firstName: 'Pessoa 49999',
      lastName: 'Silva, 44',
      custom: { cidade_natal: 'Cidade 499' },
    });

    process.stdout.write(`\n[medição] importação de ${String(ROWS)} linhas: ${(elapsed / 1000).toFixed(1)} s\n`);
    expect(elapsed).toBeLessThan(180_000);
  }, 300_000);
});
