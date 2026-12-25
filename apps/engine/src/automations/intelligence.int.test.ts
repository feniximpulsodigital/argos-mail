/**
 * Fase 7 de ponta a ponta: segmentos com negação temporal (relógio fixo), eventos em lote, jornadas
 * com espera, ramificação e webhook (pausa mantém as jornadas), "adicionar à lista" sem reinscrever
 * descadastrados, email por automação com meta, gatilho por data e por segmento, limite do plano.
 */
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OWNER_EMAIL,
  OWNER_PASSWORD,
  startEngineHarness,
  type ConsoleClient,
  type EngineHarness,
} from '../testing/harness.ts';

let h: EngineHarness;
let owner: ConsoleClient;
let senderId = '';
let templateId = '';
let clientesId = '';
let vipId = '';
const ids: Record<string, string> = {};

const DOMAIN = 'loja-jornadas.com.br';
const DAY = 86_400_000;
const SECRET = 'segredo-do-webhook-de-teste';

function json<T>(response: LightMyRequestResponse, status: number): Promise<T> {
  if (response.statusCode !== status) {
    return Promise.reject(
      new Error(`esperado ${String(status)}, veio ${String(response.statusCode)}: ${response.body}`),
    );
  }
  // 204 não tem corpo.
  return Promise.resolve(response.body === '' ? (undefined as T) : response.json<T>());
}

/** A sessão do console vale 24 h: depois de avançar o relógio, entra de novo. */
async function relogin(): Promise<void> {
  owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD);
}

async function post<T>(url: string, payload: unknown, status = 201): Promise<T> {
  return json<T>(await owner.request({ method: 'POST', url, payload: payload as Record<string, unknown> }), status);
}

async function contact(email: string, plano?: string): Promise<string> {
  const created = await post<{ id: string }>('/v1/contacts', {
    email,
    first_name: email.split('@')[0],
    ...(plano ? { custom: { plano } } : {}),
  });
  ids[email] = created.id;
  return created.id;
}

async function subscribe(listId: string, contactId: string, resubscribe = false) {
  await post(`/v1/lists/${listId}/subscriptions`, { contact_id: contactId, require_confirmation: false, resubscribe });
}

interface Stats {
  journeys: { total: number; active: number; completed: number; exited: number; failed: number; goal_reached: number };
  nodes: Record<
    string,
    {
      visits: number;
      completed: number;
      skipped: number;
      errors: number;
      waiting: number;
      skipped_reasons: Record<string, number>;
      branches: Record<string, number>;
    }
  >;
}

interface Journey {
  id: string;
  contact_id: string;
  status: string;
  node_id: string | null;
  attempts: number;
  exit_reason: string | null;
  wait_until: string | null;
}

async function stats(id: string): Promise<Stats> {
  return json<Stats>(await owner.request({ method: 'GET', url: `/v1/automations/${id}/stats` }), 200);
}

async function journeysOf(id: string): Promise<Journey[]> {
  return (
    await json<{ data: Journey[] }>(await owner.request({ method: 'GET', url: `/v1/automations/${id}/journeys` }), 200)
  ).data;
}

function setState(id: string, status: 'active' | 'paused') {
  return owner.request({ method: 'PUT', url: `/v1/automations/${id}/state`, payload: { status } });
}

/** Servidor que recebe o webhook; responde 503 na primeira chamada (retentativa) e 200 depois. */
let hookServer: Server;
let hookUrl = '';
const hookCalls: { headers: IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  hookServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      hookCalls.push({ headers: request.headers, body });
      response.statusCode = hookCalls.length === 1 ? 503 : 200;
      response.end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${String((hookServer.address() as AddressInfo).port)}/argos`;

  h = await startEngineHarness();
  owner = await h.setupOwner();
  await post('/v1/sending-domains', { domain: DOMAIN });
  await h.services.domains.checkPending();
  await h.db.execute(sql`UPDATE sending_domains SET status = 'verified', verified_at = now() - interval '60 days'`);
  senderId = (await post<{ id: string }>('/v1/senders', { email: `ola@${DOMAIN}`, name: 'Loja Jornadas' })).id;
  templateId = (
    await post<{ id: string }>('/v1/templates', {
      name: 'Boas-vindas',
      category: 'marketing',
      subject: 'Bem-vinda, {{ contact.first_name }}',
      editor: 'blocks',
      document: {
        version: 1,
        settings: {},
        blocks: [{ type: 'heading', id: 'h1', text: 'Oi, {{ contact.first_name }}!' }],
      },
    })
  ).id;
  await post('/v1/custom-fields', { key: 'plano', label: 'Plano', type: 'text' });
  await post('/v1/custom-fields', { key: 'aniversario', label: 'Aniversário', type: 'date' });
  clientesId = (await post<{ id: string }>('/v1/lists', { name: 'Clientes', double_opt_in: false })).id;
  vipId = (await post<{ id: string }>('/v1/lists', { name: 'VIP', double_opt_in: false })).id;
}, 180_000);

afterAll(async () => {
  hookServer.close();
  await h.close();
});

describe('eventos e segmentos', () => {
  it('eventos em lote criam o contato que falta, são idempotentes pelo id e vão para a linha do tempo', async () => {
    await contact('ana@cliente.test', 'pro');
    await contact('bruno@cliente.test', 'free');
    await contact('carla@cliente.test', 'pro');
    const now = h.clock.now().getTime();
    const result = await post<{
      accepted: number;
      duplicates: number;
      errors: number;
      results: { status: string; contact_created?: boolean; contact_id?: string; error?: string }[];
    }>(
      '/v1/events',
      {
        events: [
          {
            id: 'pedido-1',
            name: 'compra',
            email: 'ana@cliente.test',
            value_cents: 15_000,
            occurred_at: new Date(now - 10 * DAY).toISOString(),
            properties: { produto: { sku: 'CAMISETA-01' } },
          },
          {
            id: 'pedido-2',
            name: 'compra',
            email: 'bruno@cliente.test',
            value_cents: 9_000,
            occurred_at: new Date(now - 40 * DAY).toISOString(),
          },
          { name: 'visita', email: 'Novo@Cliente.test ' },
          { name: 'compra', contact_id: '0190a000-0000-7000-8000-00000000dead' },
          { name: 'compra', email: 'ana@cliente.test', occurred_at: new Date(now + DAY).toISOString() },
        ],
      },
      202,
    );
    expect(result.accepted).toBe(3);
    expect(result.errors).toBe(2);
    expect(result.results[2]).toMatchObject({ status: 'accepted', contact_created: true });
    expect(result.results[3]?.error).toMatch(/não encontrado/);
    expect(result.results[4]?.error).toMatch(/futuro/);
    ids['novo@cliente.test'] = result.results[2]?.contact_id ?? '';

    const again = await post<{ accepted: number; duplicates: number }>(
      '/v1/events',
      { events: [{ id: 'pedido-1', name: 'compra', email: 'ana@cliente.test' }] },
      202,
    );
    expect(again).toMatchObject({ accepted: 0, duplicates: 1 });

    const timeline = await json<{ data: { kind: string; data: { name?: string } }[] }>(
      await owner.request({ method: 'GET', url: `/v1/contacts/${ids['ana@cliente.test'] ?? ''}/timeline` }),
      200,
    );
    expect(timeline.data.filter((e) => e.kind === 'event' && e.data.name === 'compra')).toHaveLength(1);
    const names = await json<{ data: { name: string; count: number }[] }>(
      await owner.request({ method: 'GET', url: '/v1/event-names' }),
      200,
    );
    expect(names.data.find((n) => n.name === 'compra')?.count).toBe(2);
  });

  it('"não comprou nos últimos 30 dias" está certo hoje e continua certo depois que o tempo passa', async () => {
    const notBought = { type: 'event', name: 'compra', within_days: 30, negate: true };
    const definition = {
      type: 'group',
      operator: 'and',
      conditions: [notBought, { type: 'field', field: 'custom.plano', operator: 'is_set' }],
    };
    const preview = await post<{ count: number; sample: { email: string }[] }>(
      '/v1/segment-previews',
      { definition },
      200,
    );
    expect(preview.count).toBe(2);
    expect(preview.sample.map((c) => c.email).sort()).toEqual(['bruno@cliente.test', 'carla@cliente.test']);

    // Outras formas: valor somado e propriedade do evento; OU entre ramos.
    const big = await post<{ count: number }>(
      '/v1/segment-previews',
      { definition: { type: 'event', name: 'compra', aggregate: { fn: 'sum_value', operator: 'gte', value: 10_000 } } },
      200,
    );
    expect(big.count).toBe(1);
    const sku = await post<{ count: number }>(
      '/v1/segment-previews',
      {
        definition: {
          type: 'group',
          operator: 'or',
          conditions: [
            {
              type: 'event',
              name: 'compra',
              properties: [{ path: 'produto.sku', operator: 'equals', value: 'camiseta-01' }],
            },
            { type: 'field', field: 'email', operator: 'starts_with', value: 'NOVO' },
          ],
        },
      },
      200,
    );
    expect(sku.count).toBe(2);
    const invalid = await owner.request({
      method: 'POST',
      url: '/v1/segment-previews',
      payload: { definition: { type: 'field', field: 'custom.nao_existe', operator: 'is_set' } },
    });
    expect(invalid.statusCode).toBe(422);

    const segment = await post<{ id: string; status: string; contacts_count: number; relative_dates: boolean }>(
      '/v1/segments',
      { name: 'Sem compra há 30 dias', definition },
    );
    const computed = await json<{ status: string; contacts_count: number; relative_dates: boolean }>(
      await owner.request({ method: 'GET', url: `/v1/segments/${segment.id}` }),
      200,
    );
    expect(computed).toMatchObject({ status: 'ready', contacts_count: 2, relative_dates: true });

    // 25 dias depois, a compra da Ana fica com 35 dias: ela entra no segmento no recálculo diário.
    h.clock.advanceMs(25 * DAY);
    await relogin();
    expect(await h.services.segments.markRelativeDirty()).toBeGreaterThanOrEqual(1);
    await h.services.segments.refreshDirty();
    const members = await json<{ data: { email: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/segments/${segment.id}/members` }),
      200,
    );
    expect(members.data.map((m) => m.email).sort()).toEqual([
      'ana@cliente.test',
      'bruno@cliente.test',
      'carla@cliente.test',
    ]);
  });
});

describe('automações', () => {
  let flowId = '';

  it('jornada de 3 passos (espera, ramificação, webhook) roda até o fim, e a pausa mantém as jornadas', async () => {
    await contact('dora@cliente.test', 'free');
    // Bruno saiu da lista VIP: "adicionar à lista" não pode reinscrevê-lo.
    await subscribe(vipId, ids['bruno@cliente.test'] ?? '');
    await json(
      await owner.request({
        method: 'DELETE',
        url: `/v1/lists/${vipId}/subscriptions/${ids['bruno@cliente.test'] ?? ''}`,
      }),
      204,
    );

    const flow = await post<{ id: string; graph: { nodes: { id: string; config: Record<string, unknown> }[] } }>(
      '/v1/automations',
      {
        name: 'Pós-cadastro',
        trigger: { kind: 'event', name: 'cadastro_completo' },
        entry_mode: 'once',
        graph: {
          start: 'espera',
          nodes: [
            { id: 'espera', type: 'wait', config: { amount: 2, unit: 'days' }, next: 'plano' },
            {
              id: 'plano',
              type: 'condition',
              config: { condition: { type: 'field', field: 'custom.plano', operator: 'equals', value: 'pro' } },
              yes: 'avisa',
              no: 'vip',
            },
            { id: 'avisa', type: 'webhook', config: { url: hookUrl, secret: SECRET } },
            { id: 'vip', type: 'list_add', config: { list_id: vipId } },
          ],
        },
      },
    );
    flowId = flow.id;
    // O segredo nunca volta na API.
    expect(JSON.stringify(flow)).not.toContain(SECRET);
    expect(flow.graph.nodes.find((n) => n.id === 'avisa')?.config['has_secret']).toBe(true);
    await json(await setState(flowId, 'active'), 200);

    await post(
      '/v1/events',
      {
        events: ['ana@cliente.test', 'bruno@cliente.test', 'dora@cliente.test'].map((email) => ({
          name: 'cadastro_completo',
          email,
        })),
      },
      202,
    );
    expect(await h.services.automations.runDue()).toBe(3);
    let journeys = await journeysOf(flowId);
    expect(journeys).toHaveLength(3);
    expect(journeys.every((j) => j.status === 'active' && j.node_id === 'espera' && j.wait_until !== null)).toBe(true);

    // Pausada: o tempo passa, ninguém anda, ninguém sai.
    await json(await setState(flowId, 'paused'), 200);
    h.clock.advanceMs(3 * DAY);
    expect(await h.services.automations.runDue()).toBe(0);
    await relogin();
    journeys = await journeysOf(flowId);
    expect(journeys.every((j) => j.status === 'active' && j.node_id === 'espera')).toBe(true);
    expect((await stats(flowId)).nodes['espera']?.waiting).toBe(3);

    // Retomada: cada um segue o seu caminho.
    await json(await setState(flowId, 'active'), 200);
    expect(await h.services.automations.runDue()).toBe(3);
    journeys = await journeysOf(flowId);
    const byContact = new Map(journeys.map((j) => [j.contact_id, j]));
    // A primeira chamada do webhook levou 503: a jornada da Ana espera a nova tentativa.
    expect(byContact.get(ids['ana@cliente.test'] ?? '')).toMatchObject({
      status: 'active',
      node_id: 'avisa',
      attempts: 1,
    });
    expect(byContact.get(ids['bruno@cliente.test'] ?? '')?.status).toBe('completed');
    expect(byContact.get(ids['dora@cliente.test'] ?? '')?.status).toBe('completed');

    const status = await h.db.execute<{ email: string; status: string }>(sql`
      SELECT c.email, s.status::text AS status FROM subscriptions s JOIN contacts c ON c.id = s.contact_id
      WHERE s.list_id = ${vipId}::uuid ORDER BY c.email`);
    expect(status.rows).toEqual([
      { email: 'bruno@cliente.test', status: 'unsubscribed' },
      { email: 'dora@cliente.test', status: 'active' },
    ]);

    h.clock.advanceMs(31_000);
    expect(await h.services.automations.runDue()).toBe(1);
    expect(hookCalls).toHaveLength(2);
    const last = hookCalls[1];
    const timestamp = String(last?.headers['x-argos-timestamp']);
    const expected = createHmac('sha256', SECRET)
      .update(`${timestamp}.${last?.body ?? ''}`)
      .digest('hex');
    expect(last?.headers['x-argos-signature']).toBe(`v1=${expected}`);
    expect(JSON.parse(last?.body ?? '{}')).toMatchObject({
      type: 'automation.webhook',
      contact: { email: 'ana@cliente.test' },
      trigger: { name: 'cadastro_completo' },
    });

    journeys = await journeysOf(flowId);
    expect(journeys.every((j) => j.status === 'completed')).toBe(true);
    const report = await stats(flowId);
    expect(report.journeys).toMatchObject({ total: 3, completed: 3, active: 0 });
    expect(report.nodes['plano']?.branches).toEqual({ yes: 1, no: 2 });
    expect(report.nodes['vip']).toMatchObject({ completed: 1, skipped: 1, skipped_reasons: { unsubscribed: 1 } });
    expect(report.nodes['avisa']).toMatchObject({ completed: 1, errors: 0 });

    const ana = journeys.find((j) => j.contact_id === ids['ana@cliente.test']);
    const detail = await json<{ steps: { node_id: string; outcome: string; branch: string | null }[] }>(
      await owner.request({ method: 'GET', url: `/v1/journeys/${ana?.id ?? ''}` }),
      200,
    );
    expect(detail.steps.map((s) => [s.node_id, s.outcome, s.branch])).toEqual([
      ['espera', 'completed', null],
      ['plano', 'completed', 'yes'],
      ['avisa', 'completed', null],
    ]);

    // "Uma vez": o mesmo gatilho de novo não abre outra jornada.
    await post('/v1/events', { events: [{ name: 'cadastro_completo', email: 'ana@cliente.test' }] }, 202);
    expect(await journeysOf(flowId)).toHaveLength(3);
    // Ativa, a automação não muda de estrutura.
    const locked = await owner.request({
      method: 'PATCH',
      url: `/v1/automations/${flowId}`,
      payload: { entry_mode: 'every' },
    });
    expect(locked.statusCode).toBe(409);
  });

  it('email por automação com descadastro, meta que encerra a jornada e entrada "toda vez"', async () => {
    const welcome = await post<{ id: string }>('/v1/automations', {
      name: 'Boas-vindas',
      trigger: { kind: 'list_joined', list_id: clientesId },
      entry_mode: 'every',
      goal_event: 'compra',
      graph: {
        start: 'boas',
        nodes: [
          {
            id: 'boas',
            type: 'send_email',
            config: { template_id: templateId, sender_id: senderId, list_id: clientesId },
            next: 'espera',
          },
          { id: 'espera', type: 'wait', config: { amount: 1, unit: 'days' }, next: 'lembrete' },
          {
            id: 'lembrete',
            type: 'send_email',
            config: { template_id: templateId, sender_id: senderId, subject: 'Lembrete, {{ contact.first_name }}' },
          },
        ],
      },
    });
    await json(await setState(welcome.id, 'active'), 200);
    const eva = await contact('eva@cliente.test');
    const sentBefore = h.adapter.sent.length;
    await subscribe(clientesId, eva);
    await h.services.automations.runDue();
    const email = h.adapter.sent.at(-1)?.email;
    expect(h.adapter.sent.length).toBe(sentBefore + 1);
    expect(email?.subject).toBe('Bem-vinda, eva');
    expect(email?.headers?.['List-Unsubscribe']).toMatch(/\/p\/descadastro\//);
    expect(email?.html).toMatch(/Cancelar inscrição/);

    // A meta (compra) encerra a jornada antes do lembrete.
    await post('/v1/events', { events: [{ name: 'compra', email: 'eva@cliente.test' }] }, 202);
    h.clock.advanceMs(2 * DAY);
    await relogin();
    await h.services.automations.runDue();
    expect(h.adapter.sent.length).toBe(sentBefore + 1);
    let journeys = await journeysOf(welcome.id);
    expect(journeys).toMatchObject([{ status: 'completed', exit_reason: 'goal' }]);
    expect((await stats(welcome.id)).journeys.goal_reached).toBe(1);

    // "Toda vez": saiu e voltou para a lista, entra de novo.
    await json(await owner.request({ method: 'DELETE', url: `/v1/lists/${clientesId}/subscriptions/${eva}` }), 204);
    await subscribe(clientesId, eva, true);
    journeys = await journeysOf(welcome.id);
    expect(journeys).toHaveLength(2);
    expect(journeys.filter((j) => j.status === 'active')).toHaveLength(1);
    await json(await setState(welcome.id, 'paused'), 200);
  });

  it('gatilho por data (aniversário) entra uma vez por dia; o limite de automações ativas do plano vale', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(h.clock.now());
    const birthday = `1990-${today.slice(5)}`;
    const fabio = (
      await post<{ id: string }>('/v1/contacts', { email: 'fabio@cliente.test', custom: { aniversario: birthday } })
    ).id;
    await post('/v1/contacts', { email: 'gil@cliente.test', custom: { aniversario: '1990-01-01' } });
    const birthdayFlow = await post<{ id: string }>('/v1/automations', {
      name: 'Aniversário',
      trigger: { kind: 'date', field: 'custom.aniversario', mode: 'anniversary' },
      entry_mode: 'every',
      graph: { start: 'vip', nodes: [{ id: 'vip', type: 'list_add', config: { list_id: vipId } }] },
    });
    await json(await setState(birthdayFlow.id, 'active'), 200);
    expect(await h.services.automations.runDateTriggers()).toBe(1);
    expect(await h.services.automations.runDateTriggers()).toBe(0);
    const journeys = await journeysOf(birthdayFlow.id);
    expect(journeys.map((j) => j.contact_id)).toEqual([fabio]);
    await h.services.automations.runDue();

    // Plano com 3 automações ativas: Pós-cadastro e Aniversário ativas, mais duas → a quarta é barrada.
    const extra = async (name: string) =>
      post<{ id: string }>('/v1/automations', {
        name,
        trigger: { kind: 'event', name: 'qualquer' },
        graph: { start: 'fim', nodes: [{ id: 'fim', type: 'exit' }] },
      });
    const third = await extra('Terceira');
    await json(await setState(third.id, 'active'), 200);
    const fourth = await extra('Quarta');
    const refused = await setState(fourth.id, 'active');
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ resource: string }>().resource).toBe('active_automations');
    await json(await setState(third.id, 'paused'), 200);
    await json(await setState(birthdayFlow.id, 'paused'), 200);
  });

  it('entrou no segmento e campo mudou disparam jornadas; a campanha filtra a audiência pelo segmento', async () => {
    const pro = await post<{ id: string }>('/v1/segments', {
      name: 'Plano pro',
      definition: { type: 'field', field: 'custom.plano', operator: 'equals', value: 'pro' },
    });
    const onSegment = await post<{ id: string }>('/v1/automations', {
      name: 'Virou pro',
      trigger: { kind: 'segment_entered', segment_id: pro.id },
      graph: { start: 'fim', nodes: [{ id: 'fim', type: 'exit' }] },
    });
    const onField = await post<{ id: string }>('/v1/automations', {
      name: 'Mudou de plano',
      trigger: { kind: 'field_changed', field: 'custom.plano' },
      entry_conditions: { type: 'field', field: 'custom.plano', operator: 'equals', value: 'pro' },
      graph: { start: 'fim', nodes: [{ id: 'fim', type: 'exit' }] },
    });
    await json(await setState(flowId, 'paused'), 200);
    await json(await setState(onSegment.id, 'active'), 200);
    await json(await setState(onField.id, 'active'), 200);
    // O segmento em uso não pode ser excluído.
    expect((await owner.request({ method: 'DELETE', url: `/v1/segments/${pro.id}` })).statusCode).toBe(409);

    const dora = ids['dora@cliente.test'] ?? '';
    await json(
      await owner.request({ method: 'PATCH', url: `/v1/contacts/${dora}`, payload: { custom: { plano: 'pro' } } }),
      200,
    );
    // Mudança de outro campo não dispara "plano mudou".
    await json(
      await owner.request({
        method: 'PATCH',
        url: `/v1/contacts/${ids['carla@cliente.test'] ?? ''}`,
        payload: { first_name: 'Carla' },
      }),
      200,
    );
    expect((await journeysOf(onField.id)).map((j) => j.contact_id)).toEqual([dora]);
    await h.services.segments.refreshDirty();
    expect((await journeysOf(onSegment.id)).map((j) => j.contact_id)).toEqual([dora]);
    await h.services.automations.runDue();
    expect((await journeysOf(onSegment.id))[0]?.status).toBe('completed');

    // Audiência: lista VIP (dora ativa) ∩ segmento pro.
    const all = await post<{ recipients: number }>('/v1/audience-estimates', { list_ids: [vipId] }, 200);
    const filtered = await post<{ recipients: number }>(
      '/v1/audience-estimates',
      { list_ids: [vipId], segment_id: pro.id },
      200,
    );
    expect(all.recipients).toBe(2);
    expect(filtered.recipients).toBe(1);
  });
});
