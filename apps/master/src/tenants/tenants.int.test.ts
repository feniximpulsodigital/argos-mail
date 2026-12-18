import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loginAs, SAMPLE_TENANT, startHarness, type Harness, type TestSession } from '../testing/harness.ts';

let h: Harness;
let owner: TestSession;

interface PlanJson {
  id: string;
  slug: string;
  price: { id: string; version: number; monthly_cents: number };
  active_tenants: number;
}
interface TenantJson {
  id: string;
  slug: string;
  status: string;
  price_version_id: string;
  document: string;
  contact_email: string;
  allowed_transitions: string[];
}

beforeAll(async () => {
  h = await startHarness();
  owner = await loginAs(h, { email: 'dono@argos.test', role: 'owner' });
}, 120_000);
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.autoRun = false;
});

async function plan(slug: string): Promise<PlanJson> {
  const list = await owner.request('GET', '/api/plans');
  const found = list.json<{ data: PlanJson[] }>().data.find((p) => p.slug === slug);
  if (!found) throw new Error(`plano ${slug} não encontrado`);
  return found;
}

async function createTenant(slug: string, extra: Record<string, unknown> = {}) {
  const essencial = await plan('essencial');
  return owner.request('POST', '/api/tenants', { ...SAMPLE_TENANT, slug, plan_id: essencial.id, ...extra });
}

describe('planos', () => {
  it('a semente cria os 3 planos da seção 3.6 com preços em centavos', async () => {
    const list = await owner.request('GET', '/api/plans');
    const plans = list.json<{ data: (PlanJson & { highlighted: boolean })[] }>().data;
    expect(plans.map((p) => [p.slug, p.price.monthly_cents, p.highlighted])).toEqual([
      ['essencial', 14_700, false],
      ['profissional', 39_700, true],
      ['agencia', 89_700, false],
    ]);
    // Rodar a semente de novo não duplica.
    const { systemActor } = await import('../auth/permissions.ts');
    expect(await h.services.plans.seed(systemActor('teste'))).toBe(0);
  });

  it('mudança de preço cria nova versão e não altera tenants existentes', async () => {
    const before = await plan('essencial');
    const created = await createTenant('cliente-antigo');
    expect(created.statusCode).toBe(201);
    const tenant = created.json<TenantJson>();
    expect(tenant.price_version_id).toBe(before.price.id);

    const changed = await owner.request('PUT', `/api/plans/${before.id}/price`, {
      monthly_cents: 16_700,
      yearly_cents: 169_700,
    });
    expect(changed.statusCode).toBe(200);
    const after = changed.json<PlanJson>();
    expect(after.price.version).toBe(before.price.version + 1);
    expect(after.price.monthly_cents).toBe(16_700);

    const reloaded = await owner.request('GET', `/api/tenants/${tenant.id}`);
    expect(reloaded.json<TenantJson>().price_version_id).toBe(before.price.id);
    const history = await owner.request('GET', `/api/plans/${before.id}`);
    expect(history.json<{ price_history: { version: number; monthly_cents: number }[] }>().price_history).toEqual([
      expect.objectContaining({ version: 2, monthly_cents: 16_700 }),
      expect.objectContaining({ version: 1, monthly_cents: 14_700 }),
    ]);

    // Um tenant novo entra na versão nova.
    const newer = await createTenant('cliente-novo');
    expect(newer.json<TenantJson>().price_version_id).toBe(after.price.id);
  });

  it('duplica, arquiva, desarquiva e reordena', async () => {
    const source = await plan('agencia');
    const copy = (await owner.request('POST', `/api/plans/${source.id}/duplicate`)).json<
      PlanJson & { visibility: string }
    >();
    expect(copy.slug).toBe('agencia-copia');
    expect(copy.visibility).toBe('private');

    const archived = await owner.request('POST', `/api/plans/${copy.id}/archive`);
    expect(archived.json<{ status: string }>().status).toBe('archived');
    const visible = (await owner.request('GET', '/api/plans')).json<{ data: PlanJson[] }>().data;
    expect(visible.some((p) => p.id === copy.id)).toBe(false);
    const archivedPlanTenant = await owner.request('POST', '/api/tenants', {
      ...SAMPLE_TENANT,
      slug: 'plano-arquivado',
      plan_id: copy.id,
    });
    expect(archivedPlanTenant.statusCode).toBe(422);

    await owner.request('POST', `/api/plans/${copy.id}/unarchive`);
    const all = (await owner.request('GET', '/api/plans')).json<{ data: PlanJson[] }>().data;
    const reversed = all.map((p) => p.id).reverse();
    expect((await owner.request('PUT', '/api/plan-order', { plan_ids: reversed })).statusCode).toBe(204);
    const reordered = (await owner.request('GET', '/api/plans')).json<{ data: PlanJson[] }>().data;
    expect(reordered.map((p) => p.id)).toEqual(reversed);
  });
});

describe('tenants', () => {
  it('valida CNPJ, slug reservado e duplicado com 422/409', async () => {
    const badDocument = await createTenant('doc-invalido', { document: '11.222.333/0001-82' });
    expect(badDocument.statusCode).toBe(422);
    expect(badDocument.json()).toMatchObject({ errors: [{ path: 'document' }] });

    const reserved = await createTenant('admin');
    expect(reserved.statusCode).toBe(422);
    expect(reserved.json()).toMatchObject({ detail: 'Este subdomínio é reservado.' });

    expect((await createTenant('repetido')).statusCode).toBe(201);
    const duplicate = await createTenant('repetido');
    expect(duplicate.statusCode).toBe(422);
    expect(duplicate.json()).toMatchObject({ detail: 'Este subdomínio já está em uso.' });

    const cep = await createTenant('cep-ruim', { address: { ...SAMPLE_TENANT.address, postal_code: '123' } });
    expect(cep.statusCode).toBe(422);
  });

  it('normaliza documento e email; CPF e CNPJ alfanumérico são aceitos', async () => {
    const tenant = (await createTenant('normaliza')).json<TenantJson>();
    expect(tenant.document).toBe('11222333000181');
    expect(tenant.contact_email).toBe('maria@acme.com.br');
    expect((await createTenant('pessoa-fisica', { document: '529.982.247-25' })).statusCode).toBe(201);
    expect((await createTenant('cnpj-alfa', { document: '12.ABC.345/01DE-35' })).statusCode).toBe(201);
  });

  it('modo de cobrança diferente do padrão exige motivo e fica no histórico', async () => {
    const missing = await createTenant('sem-motivo', { billing: { mode: 'custom_price', custom_price_cents: 9900 } });
    expect(missing.statusCode).toBe(422);

    const tenant = (
      await createTenant('desconto', {
        billing: { mode: 'discount', discount: { kind: 'percent', value: 1500, months: 3 } },
        billing_reason: 'Parceiro de lançamento',
      })
    ).json<TenantJson>();
    const changed = await owner.request('PUT', `/api/tenants/${tenant.id}/billing`, {
      billing: { mode: 'custom_price', custom_price_cents: 12_000 },
      reason: 'Negociação anual',
    });
    expect(changed.statusCode).toBe(200);
    const detail = (await owner.request('GET', `/api/tenants/${tenant.id}`)).json<{
      events: { kind: string; reason: string; actor: string }[];
    }>();
    expect(detail.events.filter((e) => e.kind === 'billing_mode_change').map((e) => [e.reason, e.actor])).toEqual([
      ['Negociação anual', 'dono@argos.test'],
      ['Parceiro de lançamento', 'dono@argos.test'],
    ]);
  });

  it('transições seguem a máquina de estados, com autor e motivo', async () => {
    const tenant = (await createTenant('transicoes')).json<TenantJson>();
    expect(tenant.status).toBe('pending_payment');
    expect(tenant.allowed_transitions).toEqual(['provisioning', 'canceled']);

    const invalid = await owner.request('POST', `/api/tenants/${tenant.id}/transitions`, {
      to: 'active',
      reason: 'pular o provisionamento',
    });
    expect(invalid.statusCode).toBe(409);

    const canceled = await owner.request('POST', `/api/tenants/${tenant.id}/transitions`, {
      to: 'canceled',
      reason: 'Desistiu da compra',
    });
    expect(canceled.json<TenantJson>().status).toBe('canceled');
    const detail = (await owner.request('GET', `/api/tenants/${tenant.id}`)).json<{
      events: { kind: string; from_status: string | null; to_status: string | null; reason: string }[];
    }>();
    expect(detail.events[0]).toMatchObject({
      kind: 'status_change',
      from_status: 'pending_payment',
      to_status: 'canceled',
      reason: 'Desistiu da compra',
    });
  });

  it('cortesia começa a provisionar na hora; pagamento pendente não', async () => {
    const pending = (await createTenant('aguarda')).json<TenantJson>();
    expect(pending.status).toBe('pending_payment');
    const courtesy = (
      await createTenant('cortesia', {
        billing: { mode: 'courtesy', ends_at: null, end_action: 'suspend' },
        billing_reason: 'Cliente piloto',
      })
    ).json<TenantJson>();
    expect(courtesy.status).toBe('provisioning');
    const runs = (await owner.request('GET', `/api/tenants/${courtesy.id}/provisioning-runs`)).json<{
      data: { id: string; status: string }[];
    }>().data;
    expect(runs).toHaveLength(1);
    expect(h.pendingRuns).toContain(runs[0]?.id);
  });

  it('busca e pagina a lista', async () => {
    const search = await owner.request('GET', '/api/tenants?q=cortesia');
    expect(search.json<{ data: TenantJson[] }>().data.map((t) => t.slug)).toEqual(['cortesia']);
    const firstPage = (await owner.request('GET', '/api/tenants?limit=2')).json<{
      data: TenantJson[];
      next_cursor: string | null;
    }>();
    expect(firstPage.data).toHaveLength(2);
    expect(firstPage.next_cursor).not.toBeNull();
    const second = (await owner.request('GET', `/api/tenants?limit=2&cursor=${firstPage.next_cursor ?? ''}`)).json<{
      data: TenantJson[];
    }>();
    expect(second.data[0]?.id).not.toBe(firstPage.data[0]?.id);
  });
});
