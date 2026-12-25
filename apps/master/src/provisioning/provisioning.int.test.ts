import { signRequest } from '@argos/shared/internal-api';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { provisioningRuns, provisioningSteps, servers, silos } from '../db/schema.ts';
import { loginAs, SAMPLE_TENANT, startHarness, type Harness, type TestSession } from '../testing/harness.ts';
import { PROVISION_STEPS } from './steps.ts';

let h: Harness;
let owner: TestSession;
let planId: string;

interface RunJson {
  id: string;
  status: string;
  error: string | null;
  steps: {
    step: string;
    status: string;
    attempts: number;
    error: string | null;
    output: Record<string, unknown> | null;
  }[];
}

beforeAll(async () => {
  h = await startHarness();
  owner = await loginAs(h, { email: 'dono@argos.test', role: 'owner' });
  const plans = (await owner.request('GET', '/api/plans')).json<{ data: { id: string; slug: string }[] }>().data;
  planId = plans.find((p) => p.slug === 'profissional')?.id ?? '';
}, 120_000);
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.autoRun = true;
  h.orchestrator.failOnce.clear();
  h.engines.unreachable = false;
  h.engines.healthStatus = 'ok';
});

async function createCourtesy(slug: string) {
  const response = await owner.request('POST', '/api/tenants', {
    ...SAMPLE_TENANT,
    slug,
    contact_email: `${slug}@cliente.test`,
    plan_id: planId,
    billing: { mode: 'courtesy', ends_at: null, end_action: 'suspend' },
    billing_reason: 'Teste de provisionamento',
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

async function latestRun(tenantId: string): Promise<RunJson> {
  const runs = (await owner.request('GET', `/api/tenants/${tenantId}/provisioning-runs`)).json<{
    data: { id: string }[];
  }>().data;
  return (await owner.request('GET', `/api/provisioning-runs/${runs[0]?.id ?? ''}`)).json<RunJson>();
}

describe('provisionamento', () => {
  it('cortesia: provisiona todos os passos, ativa o tenant e envia o email de boas-vindas', async () => {
    const tenantId = await createCourtesy('completo');
    const run = await latestRun(tenantId);
    expect(run.status).toBe('succeeded');
    expect(run.steps.map((s) => [s.step, s.status])).toEqual(PROVISION_STEPS.map((s) => [s, 'succeeded']));
    // O link de ativação nunca sai pela API, nem cifrado.
    expect(JSON.stringify(run)).not.toContain('activation_url');

    const tenant = (await owner.request('GET', `/api/tenants/${tenantId}`)).json<{
      status: string;
      silo: { project_name: string; public_url: string; last_health_ok: boolean; engine_version: string };
    }>();
    expect(tenant.status).toBe('active');
    expect(tenant.silo).toMatchObject({
      project_name: 't-completo',
      public_url: 'http://completo.argos.test',
      last_health_ok: true,
      engine_version: '0.1.0-fake',
    });

    const spec = h.orchestrator.specs.get('t-completo');
    expect(spec?.resources).toEqual({ engine: { cpu: 1, memory_mb: 1024 }, database: { cpu: 1, memory_mb: 1024 } });
    expect(spec?.engineEnv).toMatchObject({ TENANT_ID: tenantId, TENANT_SLUG: 'completo', COOKIE_SECURE: 'true' });
    expect(spec?.engineEnv['INTERNAL_API_SECRETS']?.length).toBeGreaterThanOrEqual(32);

    const silo = await h.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
    // Segredos cifrados no banco, nunca em claro.
    expect(silo?.internalSecretEnc).toMatch(/^v1:/);
    expect(silo?.internalSecretEnc).not.toContain(spec?.engineEnv['INTERNAL_API_SECRETS'] ?? '???');

    const email = h.mailer.sent.find((m) => m.to === 'completo@cliente.test');
    expect(email?.subject).toBe('Sua conta no Argos Mail está pronta');
    expect(email?.text).toContain('https://completo.argos.test/activate#token=');
    expect(h.aws.calls).toContain('ensure:completo');
  });

  it('falha no meio e reexecução continua do passo que falhou', async () => {
    h.orchestrator.failOnce.add('ensureEngine');
    const tenantId = await createCourtesy('retoma');
    const failed = await latestRun(tenantId);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('create_engine');
    const byStep = Object.fromEntries(failed.steps.map((s) => [s.step, s.status]));
    expect(byStep).toMatchObject({ create_database: 'succeeded', create_engine: 'failed', create_domain: 'pending' });

    const alerts = (await owner.request('GET', '/api/alerts')).json<{ data: { kind: string; tenant_id: string }[] }>()
      .data;
    expect(alerts).toContainEqual(expect.objectContaining({ kind: 'provisioning_failed', tenant_id: tenantId }));
    expect((await owner.request('GET', `/api/tenants/${tenantId}`)).json<{ status: string }>().status).toBe(
      'provisioning',
    );

    const callsBefore = h.orchestrator.calls.length;
    const retry = await owner.request('POST', `/api/provisioning-runs/${failed.id}/retries`);
    expect(retry.statusCode).toBe(202);
    const resumed = await latestRun(tenantId);
    expect(resumed.id).toBe(failed.id);
    expect(resumed.status).toBe('succeeded');
    // Os passos que já tinham dado certo não rodaram de novo.
    expect(h.orchestrator.calls.slice(callsBefore)).toEqual(['ensureEngine', 'ensureDomain']);
    expect(resumed.steps.find((s) => s.step === 'create_engine')?.attempts).toBe(2);
    expect(resumed.steps.find((s) => s.step === 'create_database')?.attempts).toBe(1);

    const open = (await owner.request('GET', '/api/alerts')).json<{ data: { kind: string; tenant_id: string }[] }>()
      .data;
    expect(open.some((a) => a.kind === 'provisioning_failed' && a.tenant_id === tenantId)).toBe(false);
  });

  it('processo morto no meio de um passo: a execução continua desse passo', async () => {
    const tenantId = await createCourtesy('morto');
    const runId = (await latestRun(tenantId)).id;
    // Recria o estado que um processo deixaria ao morrer durante wait_healthy: a execução e o passo
    // ficam "running" e os seguintes, pendentes.
    await h.db
      .update(provisioningRuns)
      .set({ status: 'running', finishedAt: null })
      .where(eq(provisioningRuns.id, runId));
    for (const step of PROVISION_STEPS.slice(PROVISION_STEPS.indexOf('wait_healthy'))) {
      await h.db
        .update(provisioningSteps)
        .set({ status: step === 'wait_healthy' ? 'running' : 'pending', finishedAt: null })
        .where(and(eq(provisioningSteps.runId, runId), eq(provisioningSteps.step, step)));
    }
    const engineCalls = h.engines.requests.length;
    const orchestratorCalls = h.orchestrator.calls.length;

    // O worker que sobe de novo pega o job e executa: continua de wait_healthy.
    await expect(h.services.provisioning.execute(runId)).resolves.toBe('succeeded');
    expect((await latestRun(tenantId)).status).toBe('succeeded');
    expect(h.orchestrator.calls.length).toBe(orchestratorCalls);
    expect(h.engines.requests.slice(engineCalls).map((r) => r.split(' ')[1])).toEqual([
      '/internal/health',
      '/internal/bootstrap',
    ]);
  });

  it('duas execuções simultâneas do mesmo job: só uma trabalha', async () => {
    h.autoRun = false;
    const tenantId = await createCourtesy('concorrente');
    const runId = h.pendingRuns.pop() ?? '';
    const results = await Promise.all([h.services.provisioning.execute(runId), h.services.provisioning.execute(runId)]);
    expect(results).toContain('succeeded');
    const run = await latestRun(tenantId);
    expect(run.status).toBe('succeeded');
    // Nenhum passo rodou duas vezes (o advisory lock barra o segundo executor).
    expect(run.steps.every((step) => step.attempts === 1)).toBe(true);
  });

  it('DNS da plataforma: aponta o endereço do cliente para o IP do servidor dele', async () => {
    const semIp = await latestRun(await createCourtesy('sem-ip'));
    expect(semIp.steps.find((s) => s.step === 'create_domain')?.output).toMatchObject({ dns: 'server_without_ip' });
    expect(h.dns.records.has('sem-ip.argos.test')).toBe(false);

    await h.db.update(servers).set({ publicIpv4: '203.0.113.10' });
    const comIp = await latestRun(await createCourtesy('com-ip'));
    expect(comIp.status).toBe('succeeded');
    expect(comIp.steps.find((s) => s.step === 'create_domain')?.output).toMatchObject({ dns: 'created' });
    expect(h.dns.records.get('com-ip.argos.test')).toBe('203.0.113.10');

    // O IP aparece (e é editável) na API dos servidores; IP inválido é recusado.
    const list = (await owner.request('GET', '/api/servers')).json<{ data: { id: string; public_ipv4: string }[] }>();
    const server = list.data[0];
    expect(server?.public_ipv4).toBe('203.0.113.10');
    const bad = await owner.request('PATCH', `/api/servers/${server?.id ?? ''}`, { public_ipv4: '999.1.1.1' });
    expect(bad.statusCode).toBe(422);
    await h.db.update(servers).set({ publicIpv4: null });
  });

  it('não escolhe servidor acima de 80% de memória', async () => {
    await h.db.update(servers).set({
      lastCapacity: { memoryUsedPct: 91, diskUsedPct: 10, cpuUsedPct: 5, memoryTotalMb: 8000, measuredAt: '' },
    });
    const tenantId = await createCourtesy('lotado');
    const run = await latestRun(tenantId);
    expect(run.status).toBe('failed');
    expect(run.steps[0]).toMatchObject({ step: 'select_server', status: 'failed' });
    expect(run.steps[0]?.error).toContain('Nenhum servidor ativo com capacidade');

    await h.db.update(servers).set({ lastCapacity: null });
    await owner.request('POST', `/api/provisioning-runs/${run.id}/retries`);
    expect((await latestRun(tenantId)).status).toBe('succeeded');
  });

  async function serverAndSilos() {
    const [server] = await h.db.select().from(servers);
    const count = (
      await h.db
        .select()
        .from(silos)
        .where(eq(silos.serverId, server?.id ?? ''))
    ).length;
    return { id: server?.id ?? '', count };
  }

  async function setMaxSilos(serverId: string, maxSilos: number | null) {
    const response = await owner.request('PATCH', `/api/servers/${serverId}`, { max_silos: maxSilos });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ max_silos: number | null }>().max_silos).toBe(maxSilos);
  }

  it('respeita o máximo de clientes do servidor; 0 = nenhum cliente novo', async () => {
    const server = await serverAndSilos();
    await setMaxSilos(server.id, server.count);
    const tenantId = await createCourtesy('sem-vaga');
    let run = await latestRun(tenantId);
    expect(run.status).toBe('failed');
    expect(run.steps[0]).toMatchObject({ step: 'select_server', status: 'failed' });
    expect(run.steps[0]?.error).toContain('vaga de silo');

    await setMaxSilos(server.id, 0);
    await owner.request('POST', `/api/provisioning-runs/${run.id}/retries`);
    run = await latestRun(tenantId);
    expect(run.status).toBe('failed');

    await setMaxSilos(server.id, null);
    await owner.request('POST', `/api/provisioning-runs/${run.id}/retries`);
    expect((await latestRun(tenantId)).status).toBe('succeeded');
    expect((await serverAndSilos()).count).toBe(server.count + 1);
  });

  it('duas execuções simultâneas de clientes diferentes não passam do limite de clientes', async () => {
    const server = await serverAndSilos();
    await setMaxSilos(server.id, server.count + 1);
    h.autoRun = false;
    await createCourtesy('vaga-a');
    await createCourtesy('vaga-b');
    const runIds = h.pendingRuns.splice(0);
    h.autoRun = true; // o beforeAll do próximo describe provisiona antes do beforeEach
    expect(runIds).toHaveLength(2);
    const results = await Promise.all(runIds.map((id) => h.services.provisioning.execute(id)));
    expect([...results].sort()).toEqual(['failed', 'succeeded']);
    expect((await serverAndSilos()).count).toBe(server.count + 1);
    await setMaxSilos(server.id, null);
  });
});

describe('heartbeat e monitoramento', () => {
  let tenantId: string;
  let secret: string;

  beforeAll(async () => {
    tenantId = await createCourtesy('monitorado');
    secret = h.orchestrator.specs.get('t-monitorado')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';
  });

  function heartbeat(signingSecret: string, body: Record<string, unknown> = {}) {
    const payload = JSON.stringify({
      tenant_id: tenantId,
      version: '0.1.1',
      sent_at: h.clock.now().toISOString(),
      status: 'ok',
      ...body,
    });
    const headers = signRequest(
      signingSecret,
      { method: 'POST', pathWithQuery: '/internal/heartbeat', body: payload },
      { now: h.clock.now() },
    );
    return h.app.inject({
      method: 'POST',
      url: '/internal/heartbeat',
      headers: { ...headers, 'content-type': 'application/json' },
      payload,
    });
  }

  it('aceita heartbeat assinado com o segredo do silo e recusa o resto', async () => {
    const ok = await heartbeat(secret);
    expect(ok.statusCode).toBe(200);
    const silo = await h.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
    expect(silo?.lastHeartbeatAt?.toISOString()).toBe(h.clock.now().toISOString());
    expect(silo?.engineVersion).toBe('0.1.1');

    expect((await heartbeat('x'.repeat(43))).statusCode).toBe(401);
    expect((await heartbeat(secret, { tenant_id: '0190a000-0000-7000-8000-00000000ffff' })).statusCode).toBe(401);

    // Replay: a mesma requisição assinada duas vezes.
    const payload = JSON.stringify({
      tenant_id: tenantId,
      version: '1',
      sent_at: h.clock.now().toISOString(),
      status: 'ok',
    });
    const headers = signRequest(
      secret,
      { method: 'POST', pathWithQuery: '/internal/heartbeat', body: payload },
      { now: h.clock.now() },
    );
    const send = () =>
      h.app.inject({
        method: 'POST',
        url: '/internal/heartbeat',
        headers: { ...headers, 'content-type': 'application/json' },
        payload,
      });
    expect((await send()).statusCode).toBe(200);
    expect((await send()).statusCode).toBe(401);
  });

  it('alerta silo fora do ar e heartbeat atrasado, e fecha quando volta', async () => {
    const open = async () =>
      (await owner.request('GET', '/api/alerts'))
        .json<{ data: { kind: string; tenant_id: string | null }[] }>()
        .data.filter((a) => a.tenant_id === tenantId);

    await heartbeat(secret);
    const report = await h.services.monitor.checkSilos();
    expect(report.checked).toBeGreaterThan(0);
    expect(await open()).toEqual([]);

    h.engines.unreachable = true;
    h.clock.advanceMs(4 * 60_000);
    await h.services.monitor.checkSilos();
    await h.services.monitor.checkSilos(); // segunda rodada não duplica
    expect((await open()).map((a) => a.kind).sort()).toEqual(['heartbeat_missing', 'silo_down']);

    h.engines.unreachable = false;
    await heartbeat(secret);
    await h.services.monitor.checkSilos();
    expect(await open()).toEqual([]);
    const dashboard = (await owner.request('GET', '/api/dashboard')).json<{
      tenants_by_status: Record<string, number>;
    }>();
    expect(dashboard.tenants_by_status['active']).toBeGreaterThan(0);
  });

  it('mede a capacidade dos servidores e alerta acima do limite', async () => {
    h.orchestrator.capacityValue = { ...h.orchestrator.capacityValue, diskUsedPct: 95 };
    await h.services.monitor.checkServers();
    const alerts = (await owner.request('GET', '/api/alerts')).json<{ data: { kind: string; message: string }[] }>()
      .data;
    expect(alerts).toContainEqual(expect.objectContaining({ kind: 'server_capacity' }));
    const list = (await owner.request('GET', '/api/servers')).json<{ data: { over_capacity: string | null }[] }>().data;
    expect(list[0]?.over_capacity).toContain('disco em 95%');

    h.orchestrator.capacityValue = { ...h.orchestrator.capacityValue, diskUsedPct: 40 };
    await h.services.monitor.checkServers();
    const after = (await owner.request('GET', '/api/alerts')).json<{ data: { kind: string }[] }>().data;
    expect(after.some((a) => a.kind === 'server_capacity')).toBe(false);
  });
});

describe('suporte, comunicados e resumo de cobrança para o console', () => {
  let tenantId: string;
  let secret: string;

  beforeAll(async () => {
    tenantId = await createCourtesy('suportado');
    secret = h.orchestrator.specs.get('t-suportado')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';
  });

  it('suporte gera o link de uso único com motivo; fica no audit log; financeiro não pode', async () => {
    const support = await loginAs(h, { email: 'suporte@argos.test', role: 'suporte' });
    const noReason = await support.request('POST', `/api/tenants/${tenantId}/support-sessions`, { reason: '' });
    expect(noReason.statusCode).toBe(422);
    const created = await support.request('POST', `/api/tenants/${tenantId}/support-sessions`, {
      reason: 'Chamado 42: dúvida na importação',
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json<{ login_url: string }>().login_url).toContain('/suporte#token=');
    expect(h.engines.received.get('support:t-suportado')).toMatchObject({
      operator: { email: 'suporte@argos.test' },
      reason: 'Chamado 42: dúvida na importação',
      ttl_seconds: 900,
    });
    const audit = await h.pool.query(
      "SELECT actor_label, details FROM audit_log WHERE action = 'support.impersonate' AND allowed",
    );
    expect(audit.rows[0]).toMatchObject({ details: { reason: 'Chamado 42: dúvida na importação' } });

    const finance = await loginAs(h, { email: 'financeiro-sup@argos.test', role: 'financeiro' });
    const denied = await finance.request('POST', `/api/tenants/${tenantId}/support-sessions`, {
      reason: 'curiosidade apenas',
    });
    expect(denied.statusCode).toBe(403);
  });

  it('comunicado novo vai para os silos no ar', async () => {
    const created = await owner.request('POST', '/api/announcements', {
      title: 'Manutenção no domingo',
      body: 'Das 2h às 3h, envios podem atrasar.',
      severity: 'warning',
      starts_at: h.clock.now().toISOString(),
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json<{ pushed: number }>().pushed).toBeGreaterThanOrEqual(1);
    expect(h.engines.received.get('announcements:t-suportado')).toMatchObject({
      announcements: [expect.objectContaining({ title: 'Manutenção no domingo', severity: 'warning' })],
    });
    const id = created.json<{ id: string }>().id;
    expect((await owner.request('DELETE', `/api/announcements/${id}`)).statusCode).toBe(204);
    expect(h.engines.received.get('announcements:t-suportado')).toEqual({ announcements: [] });
  });

  it('o engine consulta o resumo de cobrança assinado com o segredo do silo', async () => {
    const payload = JSON.stringify({ tenant_id: tenantId });
    const headers = signRequest(
      secret,
      { method: 'POST', pathWithQuery: '/internal/billing-summaries', body: payload },
      { now: h.clock.now() },
    );
    const response = await h.app.inject({
      method: 'POST',
      url: '/internal/billing-summaries',
      headers: { ...headers, 'content-type': 'application/json' },
      payload,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ billing_mode: 'courtesy', cycle_value_cents: 0, payments: [] });
  });
});

describe('domínios de envio (engine → master) e pausa do envio', () => {
  let tenantA: string;
  let secretA: string;
  let tenantB: string;
  let secretB: string;

  beforeAll(async () => {
    tenantA = await createCourtesy('remetente-a');
    secretA = h.orchestrator.specs.get('t-remetente-a')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';
    tenantB = await createCourtesy('remetente-b');
    secretB = h.orchestrator.specs.get('t-remetente-b')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';
  });

  async function internal(secret: string, path: string, body: Record<string, unknown>) {
    const payload = JSON.stringify(body);
    const headers = signRequest(secret, { method: 'POST', pathWithQuery: path, body: payload }, { now: h.clock.now() });
    return h.app.inject({
      method: 'POST',
      url: path,
      headers: { ...headers, 'content-type': 'application/json' },
      payload,
    });
  }

  it('em modo fake o silo não recebe credencial do SES e envia pelo SMTP de dev', () => {
    const env = h.orchestrator.specs.get('t-remetente-a')?.engineEnv ?? {};
    expect(env['SES_ACCESS_KEY_ID']).toBeUndefined();
    expect(h.aws.calls).toContain('ensure:remetente-a');
  });

  it('cria a identidade com DKIM e MAIL FROM; outro cliente recebe 409; o status vem do SES', async () => {
    const created = await internal(secretA, '/internal/sending-domains', {
      tenant_id: tenantA,
      domain: 'Loja-A.com.br',
    });
    expect(created.statusCode, created.body).toBe(200);
    const body = created.json<{ domain: string; mail_from_domain: string; records: { purpose: string }[] }>();
    expect(body.domain).toBe('loja-a.com.br');
    expect(body.mail_from_domain).toBe('envio.loja-a.com.br');
    expect(body.records.map((r) => r.purpose)).toEqual([
      'dkim',
      'dkim',
      'dkim',
      'mail_from_mx',
      'mail_from_spf',
      'dmarc',
    ]);

    // Idempotente para o mesmo cliente.
    const again = await internal(secretA, '/internal/sending-domains', { tenant_id: tenantA, domain: 'loja-a.com.br' });
    expect(again.json()).toEqual(created.json());

    const stolen = await internal(secretB, '/internal/sending-domains', {
      tenant_id: tenantB,
      domain: 'loja-a.com.br',
    });
    expect(stolen.statusCode).toBe(409);
    // Assinatura de um silo não vale para o tenant de outro.
    const forged = await internal(secretB, '/internal/sending-domains', { tenant_id: tenantA, domain: 'x-b.com.br' });
    expect(forged.statusCode).toBe(401);

    h.aws.pendingDomains.add('loja-a.com.br');
    const pending = await internal(secretA, '/internal/sending-domain-checks', {
      tenant_id: tenantA,
      domain: 'loja-a.com.br',
    });
    expect(pending.json()).toMatchObject({ verified_for_sending: false, dkim_status: 'pending' });
    h.aws.pendingDomains.delete('loja-a.com.br');
    const verified = await internal(secretA, '/internal/sending-domain-checks', {
      tenant_id: tenantA,
      domain: 'loja-a.com.br',
    });
    expect(verified.json()).toMatchObject({ verified_for_sending: true, dkim_status: 'success' });
    const notMine = await internal(secretB, '/internal/sending-domain-checks', {
      tenant_id: tenantB,
      domain: 'loja-a.com.br',
    });
    expect(notMine.statusCode).toBe(404);

    const overview = (await owner.request('GET', `/api/tenants/${tenantA}/sending`)).json<{
      domains: { domain: string; verifiedAt: string | null }[];
    }>();
    expect(overview.domains).toEqual([expect.objectContaining({ domain: 'loja-a.com.br' })]);
    expect(overview.domains[0]?.verifiedAt).not.toBeNull();

    // Remover libera o domínio para outro cliente.
    const removed = await internal(secretA, '/internal/sending-domain-removals', {
      tenant_id: tenantA,
      domain: 'loja-a.com.br',
    });
    expect(removed.statusCode).toBe(200);
    const taken = await internal(secretB, '/internal/sending-domains', { tenant_id: tenantB, domain: 'loja-a.com.br' });
    expect(taken.statusCode).toBe(200);
  });

  it('retransmite o email de sistema do silo pela identidade da plataforma', async () => {
    const before = h.mailer.sent.length;
    const response = await internal(secretA, '/internal/system-emails', {
      tenant_id: tenantA,
      to: 'pessoa@cliente.test',
      subject: 'Seu código de acesso: 123456',
      text: 'Use o código 123456.',
      html: '<p>Use o código 123456.</p>',
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(h.mailer.sent.slice(before)).toEqual([expect.objectContaining({ to: 'pessoa@cliente.test' })]);
  });

  it('pausa e retoma o envio com motivo; financeiro não pode', async () => {
    const finance = await loginAs(h, { email: 'financeiro-envio@argos.test', role: 'financeiro' });
    const denied = await finance.request('POST', `/api/tenants/${tenantA}/sending-pause`, {
      reason: 'Taxa de reclamação alta',
    });
    expect(denied.statusCode).toBe(403);

    const paused = await owner.request('POST', `/api/tenants/${tenantA}/sending-pause`, {
      reason: 'Taxa de reclamação alta',
    });
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json()).toMatchObject({ paused: true, pauseReason: 'Taxa de reclamação alta' });
    expect(h.aws.pausedSlugs.has('remetente-a')).toBe(true);

    const resumed = await owner.request('POST', `/api/tenants/${tenantA}/sending-resume`, {
      reason: 'Lista limpa pelo cliente',
    });
    expect(resumed.json()).toMatchObject({ paused: false, pauseReason: null });
    expect(h.aws.pausedSlugs.has('remetente-a')).toBe(false);

    const events = await h.pool.query("SELECT reason FROM tenant_events WHERE kind = 'sending' AND tenant_id = $1", [
      tenantA,
    ]);
    expect(events.rows.map((r: { reason: string }) => r.reason).sort()).toEqual([
      'Lista limpa pelo cliente',
      'Taxa de reclamação alta',
    ]);
  });
});

describe('domínio próprio do console (engine → master → orquestrador)', () => {
  async function put(secret: string, tenantId: string, domain: string | null) {
    const payload = JSON.stringify({ tenant_id: tenantId, domain });
    const headers = signRequest(
      secret,
      { method: 'PUT', pathWithQuery: '/internal/console-domain', body: payload },
      { now: h.clock.now() },
    );
    return h.app.inject({
      method: 'PUT',
      url: '/internal/console-domain',
      headers: { ...headers, 'content-type': 'application/json' },
      payload,
    });
  }

  it('liga no orquestrador, grava no cliente, recusa o domínio de outro e desliga', async () => {
    const tenantA = await createCourtesy('console-a');
    const secretA = h.orchestrator.specs.get('t-console-a')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';
    const tenantB = await createCourtesy('console-b');
    const secretB = h.orchestrator.specs.get('t-console-b')?.engineEnv['INTERNAL_API_SECRETS'] ?? '';

    expect((await put(secretB, tenantA, 'mail.loja-a.com.br')).statusCode).toBe(401);
    const ok = await put(secretA, tenantA, 'mail.loja-a.com.br');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.orchestrator.customDomains.get('t-console-a')).toBe('mail.loja-a.com.br');
    const tenant = await owner.request('GET', `/api/tenants/${tenantA}`);
    expect(tenant.json<{ custom_domain: string }>().custom_domain).toBe('mail.loja-a.com.br');

    expect((await put(secretB, tenantB, 'mail.loja-a.com.br')).statusCode).toBe(409);
    expect(h.orchestrator.customDomains.has('t-console-b')).toBe(false);

    expect((await put(secretA, tenantA, null)).statusCode).toBe(200);
    expect(h.orchestrator.customDomains.has('t-console-a')).toBe(false);
  });
});
