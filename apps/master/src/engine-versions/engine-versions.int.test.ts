import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, silos } from '../db/schema.ts';
import { loginAs, SAMPLE_TENANT, startHarness, type Harness, type TestSession } from '../testing/harness.ts';

let h: Harness;
let owner: TestSession;
let planId: string;

interface RolloutJson {
  id: string;
  kind: string;
  status: string;
  halt_reason: string | null;
  items: { slug: string; status: string; previous_image: string; target_image: string; error: string | null }[];
}

beforeAll(async () => {
  h = await startHarness();
  owner = await loginAs(h, { email: 'dono@argos.test', role: 'owner' });
  const plans = (await owner.request('GET', '/api/plans')).json<{ data: { id: string; slug: string }[] }>().data;
  planId = plans.find((p) => p.slug === 'essencial')?.id ?? '';
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function createCourtesy(slug: string): Promise<string> {
  const response = await owner.request('POST', '/api/tenants', {
    ...SAMPLE_TENANT,
    slug,
    contact_email: `${slug}@cliente.test`,
    plan_id: planId,
    billing: { mode: 'courtesy', ends_at: null, end_action: 'suspend' },
    billing_reason: 'Teste de versões do engine',
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

async function silo(tenantId: string) {
  return h.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
}

async function createVersion(version: string, extra: Record<string, unknown> = {}) {
  const response = await owner.request('POST', '/api/engine-versions', {
    version,
    image: `argos-engine:${version}`,
    ...extra,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

describe('versões do engine e rollout', () => {
  it('ondas, rollback automático quando o health falha, rollback manual e versão padrão', async () => {
    const a = await createCourtesy('onda-a');
    const b = await createCourtesy('onda-b');
    const c = await createCourtesy('onda-c');
    expect((await silo(a))?.engineImage).toBe('argos-engine:test');

    // Só o dono mexe em versões.
    const support = await loginAs(h, { email: 'suporte@argos.test', role: 'suporte' });
    const denied = await support.request('POST', '/api/engine-versions', { version: '9.9.9', image: 'x:9.9.9' });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ required_permission: string }>().required_permission).toBe('servers.write');

    const v110 = await createVersion('1.1.0', { notes: 'Primeira versão registrada' });
    expect((await owner.request('POST', '/api/engine-versions', { version: '1.1.0', image: 'y:1' })).statusCode).toBe(
      409,
    );
    expect((await owner.request('POST', '/api/engine-versions', { version: 'latest', image: 'y:1' })).statusCode).toBe(
      422,
    );

    // Onda 1: os dois silos mais antigos.
    const wave1 = await owner.request('POST', `/api/engine-versions/${v110}/rollouts`, { wave_size: 2 });
    expect(wave1.statusCode, wave1.body).toBe(201);
    const run1 = (
      await owner.request('GET', `/api/engine-rollouts/${wave1.json<{ id: string }>().id}`)
    ).json<RolloutJson>();
    expect(run1.status).toBe('completed');
    expect(run1.items.map((i) => [i.slug, i.status])).toEqual([
      ['onda-a', 'succeeded'],
      ['onda-b', 'succeeded'],
    ]);
    expect(await silo(a)).toMatchObject({ engineImage: 'argos-engine:1.1.0', engineVersion: '1.1.0' });
    expect((await silo(c))?.engineImage).toBe('argos-engine:test');

    // Onda 2 pega só quem falta; depois não sobra ninguém.
    const wave2 = (
      await owner.request('POST', `/api/engine-versions/${v110}/rollouts`, { wave_size: 10 })
    ).json<RolloutJson>();
    expect(wave2.items.map((i) => i.slug)).toEqual(['onda-c']);
    expect((await owner.request('POST', `/api/engine-versions/${v110}/rollouts`, { wave_size: 10 })).statusCode).toBe(
      409,
    );

    // Versão quebrada: o primeiro silo volta sozinho para a imagem anterior e a onda para.
    const v120 = await createVersion('1.2.0');
    h.engines.brokenImages.add('argos-engine:1.2.0');
    const broken = (
      await owner.request('POST', `/api/engine-versions/${v120}/rollouts`, { tenant_ids: [a, b] })
    ).json<RolloutJson>();
    expect(broken.status).toBe('halted');
    expect(broken.halt_reason).toContain('revertido para a imagem anterior');
    expect(broken.items.map((i) => [i.slug, i.status])).toEqual([
      ['onda-a', 'rolled_back'],
      ['onda-b', 'skipped'],
    ]);
    expect((await silo(a))?.engineImage).toBe('argos-engine:1.1.0');
    expect(h.orchestrator.images.get('t-onda-a')).toBe('argos-engine:1.1.0');
    expect(h.orchestrator.images.has('t-onda-b')).toBe(true);
    expect(h.orchestrator.calls).not.toContain('update:t-onda-b:argos-engine:1.2.0');
    const alert = await h.db.query.alerts.findFirst({
      where: and(eq(alerts.kind, 'engine_rollout_halted'), isNull(alerts.resolvedAt)),
    });
    expect(alert?.severity).toBe('critical');

    // Rollback manual de um cliente: volta para a imagem anterior ao último rollout dele.
    const rollback = await owner.request('POST', `/api/tenants/${b}/engine-rollbacks`);
    expect(rollback.statusCode, rollback.body).toBe(201);
    expect(rollback.json<RolloutJson>()).toMatchObject({
      kind: 'rollback',
      status: 'completed',
      items: [{ slug: 'onda-b', previous_image: 'argos-engine:1.1.0', target_image: 'argos-engine:test' }],
    });
    expect((await silo(b))?.engineImage).toBe('argos-engine:test');
    expect((await owner.request('POST', `/api/tenants/${b}/engine-rollbacks`)).statusCode).toBe(409);

    // Forçar backup: dispara o backup agendado; só o dono pode.
    expect((await owner.request('POST', `/api/tenants/${a}/backups`)).statusCode).toBe(202);
    expect(h.orchestrator.calls).toContain('backup:t-onda-a');
    expect((await support.request('POST', `/api/tenants/${a}/backups`)).statusCode).toBe(403);

    // Versão padrão: silos novos já nascem nela.
    expect((await owner.request('PUT', `/api/engine-versions/${v110}/default`)).statusCode).toBe(200);
    const d = await createCourtesy('onda-d');
    expect((await silo(d))?.engineImage).toBe('argos-engine:1.1.0');
    const versions = (await owner.request('GET', '/api/engine-versions')).json<{
      data: { version: string; is_default: boolean; silos: number }[];
    }>().data;
    expect(versions.find((v) => v.version === '1.1.0')).toMatchObject({ is_default: true, silos: 3 });
    expect(versions.find((v) => v.version === '1.2.0')).toMatchObject({ is_default: false, silos: 0 });
  });
});
