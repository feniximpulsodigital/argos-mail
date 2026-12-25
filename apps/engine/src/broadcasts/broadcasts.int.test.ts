import { SendError, type OutgoingEmail, type SendingAdapter, type SendResult } from '@argos/email';
import { sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '../jobs/queue.ts';
import { readTrackingToken } from '../sending/tracking.ts';
import { startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';
import type { ChunkOutcome } from './service.ts';

let h: EngineHarness;
let owner: ConsoleClient;
let senderId = '';
let templateId = '';
let templateBId = '';

const DOMAIN = 'loja-campanhas.com.br';

function json<T>(response: LightMyRequestResponse, status: number): Promise<T> {
  if (response.statusCode !== status) {
    return Promise.reject(
      new Error(`esperado ${String(status)}, veio ${String(response.statusCode)}: ${response.body}`),
    );
  }
  return Promise.resolve(response.json<T>());
}

const marketingTemplate = (name: string, heading: string) => ({
  name,
  category: 'marketing',
  subject: `${heading} {{ contact.first_name }}`,
  editor: 'blocks',
  document: {
    version: 1,
    settings: {},
    blocks: [
      { type: 'heading', id: 'h1', text: `${heading}, {{ contact.first_name }}!` },
      { type: 'button', id: 'b1', text: 'Ver ofertas', url: 'https://loja-campanhas.com.br/ofertas?cor=azul' },
    ],
  },
});

interface Broadcast {
  id: string;
  status: string;
  ab_state: string | null;
  winner_variant_id: string | null;
  recipients_count: number | null;
  scheduled_at: string | null;
  variants: { id: string; label: string }[];
}

async function createList(name: string): Promise<string> {
  return (
    await json<{ id: string }>(
      await owner.request({ method: 'POST', url: '/v1/lists', payload: { name, double_opt_in: false } }),
      201,
    )
  ).id;
}

async function addContacts(listId: string, people: { email: string; first_name: string }[]): Promise<string[]> {
  const ids: string[] = [];
  for (const person of people) {
    const contact = await json<{ id: string }>(
      await owner.request({ method: 'POST', url: '/v1/contacts', payload: person }),
      201,
    );
    await json(
      await owner.request({
        method: 'POST',
        url: `/v1/lists/${listId}/subscriptions`,
        payload: { contact_id: contact.id, require_confirmation: false },
      }),
      201,
    );
    ids.push(contact.id);
  }
  return ids;
}

async function createBroadcast(payload: Record<string, unknown>): Promise<Broadcast> {
  return await json<Broadcast>(
    await owner.request({ method: 'POST', url: '/v1/broadcasts', payload: { sender_id: senderId, ...payload } }),
    201,
  );
}

function setState(id: string, payload: Record<string, unknown>) {
  return owner.request({ method: 'PUT', url: `/v1/broadcasts/${id}/state`, payload });
}

/** Roda lotes até a campanha parar de pedir mais (o worker faz o mesmo, um job por lote). */
async function drain(id: string): Promise<ChunkOutcome> {
  for (;;) {
    const outcome = await h.services.broadcasts.sendChunk(id);
    if (outcome !== 'more') return outcome;
  }
}

async function getBroadcast(id: string): Promise<Broadcast> {
  return await json<Broadcast>(await owner.request({ method: 'GET', url: `/v1/broadcasts/${id}` }), 200);
}

interface Report {
  recipients: number;
  queue: { pending: number; failed: number; skipped: number };
  funnel: { sent: number; opened: number; clicked: number; unsubscribed: number };
  variants: { id: string; label: string; sent: number; opened: number }[];
  links: { url: string; clicks: number; unique_clicks: number }[];
}

async function report(id: string): Promise<Report> {
  return await json<Report>(await owner.request({ method: 'GET', url: `/v1/broadcasts/${id}/report` }), 200);
}

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
  await json(await owner.request({ method: 'POST', url: '/v1/sending-domains', payload: { domain: DOMAIN } }), 201);
  await h.services.domains.checkPending();
  // Domínio verificado há 2 meses: fora do aquecimento.
  await h.db.execute(sql`UPDATE sending_domains SET status = 'verified', verified_at = now() - interval '60 days'`);
  senderId = (
    await json<{ id: string }>(
      await owner.request({
        method: 'POST',
        url: '/v1/senders',
        payload: { email: `novidades@${DOMAIN}`, name: 'Loja Campanhas' },
      }),
      201,
    )
  ).id;
  templateId = (
    await json<{ id: string }>(
      await owner.request({
        method: 'POST',
        url: '/v1/templates',
        payload: marketingTemplate('Natal A', 'Feliz Natal'),
      }),
      201,
    )
  ).id;
  templateBId = (
    await json<{ id: string }>(
      await owner.request({ method: 'POST', url: '/v1/templates', payload: marketingTemplate('Natal B', 'Presentes') }),
      201,
    )
  ).id;
}, 120_000);

afterAll(async () => {
  await h.close();
});

describe('campanha', () => {
  it('sai com descadastro em um clique (RFC 8058), UTM, rodapé e rastreamento; o relatório conta tudo', async () => {
    const listId = await createList('Clientes');
    const ids = await addContacts(listId, [
      { email: 'ana@cliente.test', first_name: 'Ana' },
      { email: 'bia@cliente.test', first_name: 'Bia' },
      { email: 'caio@cliente.test', first_name: 'Caio' },
    ]);
    const before = h.adapter.sent.length;
    const broadcast = await createBroadcast({
      name: 'Natal',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
      utm: { source: 'argos', medium: 'email', campaign: 'natal' },
    });
    expect(broadcast.status).toBe('draft');
    const estimate = await json<{ recipients: number }>(
      await owner.request({ method: 'POST', url: '/v1/audience-estimates', payload: { list_ids: [listId] } }),
      200,
    );
    expect(estimate.recipients).toBe(3);

    expect((await json<Broadcast>(await setState(broadcast.id, { status: 'sending' }), 200)).status).toBe('sending');
    expect(h.queue.sent.at(-1)).toMatchObject({ name: QUEUES.broadcastSend, data: { broadcast_id: broadcast.id } });
    // Editar depois de começar: 409.
    expect(
      (await owner.request({ method: 'PATCH', url: `/v1/broadcasts/${broadcast.id}`, payload: { name: 'X' } }))
        .statusCode,
    ).toBe(409);

    expect(await drain(broadcast.id)).toBe('done');
    const done = await getBroadcast(broadcast.id);
    expect(done).toMatchObject({ status: 'completed', recipients_count: 3 });

    const sent = h.adapter.sent.slice(before);
    expect(sent.map((s) => s.email.to[0]?.email).sort()).toEqual([
      'ana@cliente.test',
      'bia@cliente.test',
      'caio@cliente.test',
    ]);
    const ana = sent.find((s) => s.email.to[0]?.email === 'ana@cliente.test');
    if (!ana) throw new Error('sem email da Ana');
    expect(ana.context.stream).toBe('marketing');
    expect(ana.email.subject).toBe('Feliz Natal Ana');
    expect(ana.email.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const unsubscribeUrl = /^<(.+)>$/.exec(ana.email.headers?.['List-Unsubscribe'] ?? '')?.[1] ?? '';
    expect(unsubscribeUrl).toContain('/p/descadastro/');
    expect(ana.email.html).toContain('Cancelar inscrição');
    expect(ana.email.text).toContain(unsubscribeUrl);

    // O link rastreado leva à URL original com os UTM (e o parâmetro que já existia).
    const clickToken = /\/t\/c\/([^"]+)"/.exec(ana.email.html)?.[1] ?? '';
    expect(readTrackingToken(h.services.keys, clickToken)).not.toBeNull();
    const target = await h.services.tracking.recordClick(clickToken, 'teste');
    expect(target).toBe(
      'https://loja-campanhas.com.br/ofertas?cor=azul&utm_source=argos&utm_medium=email&utm_campaign=natal',
    );
    const openToken = /\/t\/o\/([^"]+)"/.exec(ana.email.html)?.[1] ?? '';
    await h.services.tracking.recordOpen(openToken, 'teste');

    // Descadastro em um clique, como o provedor faz pelo cabeçalho.
    const oneClick = await h.publicApp.inject({
      method: 'POST',
      url: new URL(unsubscribeUrl).pathname,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'List-Unsubscribe=One-Click',
    });
    expect(oneClick.statusCode).toBe(200);
    const members = await json<{ data: { contact_id: string; status: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/lists/${listId}/subscriptions` }),
      200,
    );
    expect(members.data.find((m) => m.contact_id === ids[0])?.status).toBe('unsubscribed');

    const r = await report(broadcast.id);
    expect(r.recipients).toBe(3);
    expect(r.funnel).toMatchObject({ sent: 3, opened: 1, clicked: 1, unsubscribed: 1 });
    expect(r.links).toEqual([
      {
        url: 'https://loja-campanhas.com.br/ofertas?cor=azul&utm_source=argos&utm_medium=email&utm_campaign=natal',
        clicks: 1,
        unique_clicks: 1,
      },
    ]);
    const clicked = await json<{ data: { email: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/broadcasts/${broadcast.id}/recipients?stage=clicked` }),
      200,
    );
    expect(clicked.data.map((c) => c.email)).toEqual(['ana@cliente.test']);

    // Próxima campanha para a mesma lista: quem saiu não recebe.
    const again = await createBroadcast({
      name: 'Natal 2',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
    });
    await json(await setState(again.id, { status: 'sending' }), 200);
    await drain(again.id);
    expect((await getBroadcast(again.id)).recipients_count).toBe(2);
  });

  it('sem rastreamento: nenhum pixel nem redirecionamento, mas os UTM continuam', async () => {
    const listId = await createList('Sem rastreio');
    await addContacts(listId, [{ email: 'davi@cliente.test', first_name: 'Davi' }]);
    const before = h.adapter.sent.length;
    const broadcast = await createBroadcast({
      name: 'Sem rastreio',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
      utm: { source: 'argos', campaign: 'privacidade' },
      track_opens: false,
      track_clicks: false,
    });
    await json(await setState(broadcast.id, { status: 'sending' }), 200);
    await drain(broadcast.id);
    const html = h.adapter.sent[before]?.email.html ?? '';
    expect(html).not.toContain('/t/o/');
    expect(html).not.toContain('/t/c/');
    expect(html).toContain(
      'https://loja-campanhas.com.br/ofertas?cor=azul&amp;utm_source=argos&amp;utm_campaign=privacidade',
    );
  });

  it('cada email da campanha gera o webhook email.sent na mesma transação do envio', async () => {
    const hook = await owner.request({
      method: 'POST',
      url: '/v1/webhook-endpoints',
      payload: { url: 'http://127.0.0.1:9/campanhas', events: ['email.sent'] },
    });
    expect(hook.statusCode, hook.body).toBe(201);
    const listId = await createList('Com webhook');
    await addContacts(listId, [
      { email: 'hook-eva@cliente.test', first_name: 'Eva' },
      { email: 'hook-ian@cliente.test', first_name: 'Ian' },
    ]);
    const broadcast = await createBroadcast({
      name: 'Com webhook',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
    });
    await json(await setState(broadcast.id, { status: 'sending' }), 200);
    await drain(broadcast.id);
    const rows = await h.pool.query<{ type: string; to: string; broadcast: string }>(
      `SELECT event_type AS type, payload->'data'->'message'->>'to' AS to,
              payload->'data'->'message'->>'broadcast_id' AS broadcast
         FROM webhook_deliveries ORDER BY 2`,
    );
    expect(rows.rows).toEqual([
      { type: 'email.sent', to: 'hook-eva@cliente.test', broadcast: broadcast.id },
      { type: 'email.sent', to: 'hook-ian@cliente.test', broadcast: broadcast.id },
    ]);
    await owner.request({ method: 'DELETE', url: `/v1/webhook-endpoints/${hook.json<{ id: string }>().id}` });
  });

  it('agenda pela hora local do fuso escolhido e começa sozinha na hora', async () => {
    const listId = await createList('Agendada');
    await addContacts(listId, [{ email: 'eva@cliente.test', first_name: 'Eva' }]);
    const broadcast = await createBroadcast({
      name: 'Agendada',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
    });
    const scheduled = await json<Broadcast>(
      await setState(broadcast.id, {
        status: 'scheduled',
        scheduled_local: '2026-12-20T15:00',
        timezone: 'America/Manaus',
      }),
      200,
    );
    expect(scheduled).toMatchObject({ status: 'scheduled', scheduled_at: '2026-12-20T19:00:00.000Z' });
    const invalid = await setState(broadcast.id, {
      status: 'scheduled',
      scheduled_local: '2026-12-20T15:00',
      timezone: 'Marte/Base',
    });
    expect(invalid.statusCode).toBe(422);
    expect(await h.services.broadcasts.startDue()).toBe(0);
    const now = h.clock.now();
    h.clock.set('2026-12-20T19:00:30Z');
    try {
      expect(await h.services.broadcasts.startDue()).toBe(1);
      expect((await getBroadcast(broadcast.id)).status).toBe('sending');
      expect(await drain(broadcast.id)).toBe('done');
    } finally {
      h.clock.set(now);
    }
  });

  it('falha guardada e reenviada; transições inválidas dão 409', async () => {
    const listId = await createList('Falhas');
    await addContacts(listId, [
      { email: 'fabio@cliente.test', first_name: 'Fábio' },
      { email: 'gabi@cliente.test', first_name: 'Gabi' },
    ]);
    const original = h.services.runtime.adapter;
    const failing: SendingAdapter = {
      provider: 'falho',
      send: (email: OutgoingEmail, context): Promise<SendResult> =>
        email.to[0]?.email === 'gabi@cliente.test'
          ? Promise.reject(new SendError('MessageRejected', 'Endereço recusado pelo provedor', false))
          : (original ?? h.adapter).send(email, context),
    };
    h.services.runtime.adapter = failing;
    const broadcast = await createBroadcast({
      name: 'Falhas',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
    });
    try {
      await json(await setState(broadcast.id, { status: 'sending' }), 200);
      expect(await drain(broadcast.id)).toBe('done');
    } finally {
      h.services.runtime.adapter = original;
    }
    let r = await report(broadcast.id);
    expect(r.funnel.sent).toBe(1);
    expect(r.queue.failed).toBe(1);
    const failed = await json<{ data: { email: string; error: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/broadcasts/${broadcast.id}/recipients?stage=failed` }),
      200,
    );
    expect(failed.data).toEqual([
      expect.objectContaining({ email: 'gabi@cliente.test', error: 'Endereço recusado pelo provedor' }),
    ]);

    expect((await setState(broadcast.id, { status: 'paused' })).statusCode).toBe(409);
    expect((await owner.request({ method: 'DELETE', url: `/v1/broadcasts/${broadcast.id}` })).statusCode).toBe(409);

    const retry = await json<{ recipients: number }>(
      await owner.request({ method: 'POST', url: `/v1/broadcasts/${broadcast.id}/retries` }),
      202,
    );
    expect(retry.recipients).toBe(1);
    expect((await getBroadcast(broadcast.id)).status).toBe('sending');
    expect(await drain(broadcast.id)).toBe('done');
    r = await report(broadcast.id);
    expect(r.funnel.sent).toBe(2);
    expect(r.queue.failed).toBe(0);

    // Falhas de mais de 7 dias não voltam.
    await h.db.execute(
      sql`UPDATE broadcast_recipients SET status = 'failed', failed_at = '2026-12-12T00:00:00Z' WHERE broadcast_id = ${broadcast.id}::uuid`,
    );
    const old = await json<{ recipients: number }>(
      await owner.request({ method: 'POST', url: `/v1/broadcasts/${broadcast.id}/retries` }),
      202,
    );
    expect(old.recipients).toBe(0);
  });
});

describe('teste A/B', () => {
  it('envia a amostra, espera e manda a vencedora (por abertura) para o restante', async () => {
    const listId = await createList('A/B');
    const people = Array.from({ length: 40 }, (_, i) => ({
      email: `ab${String(i)}@cliente.test`,
      first_name: `P${String(i)}`,
    }));
    await addContacts(listId, people);
    const broadcast = await createBroadcast({
      name: 'Natal A/B',
      list_ids: [listId],
      variants: [
        { template_id: templateId },
        { template_id: templateBId, subject: 'Presentes para {{ contact.first_name }}' },
      ],
      ab_test: { sample_percent: 50, wait_hours: 4, metric: 'open' },
    });
    // Variações sem a configuração do teste: 422.
    const invalid = await owner.request({
      method: 'POST',
      url: '/v1/broadcasts',
      payload: {
        name: 'X',
        sender_id: senderId,
        list_ids: [listId],
        variants: [{ template_id: templateId }, { template_id: templateBId }],
      },
    });
    expect(invalid.statusCode).toBe(422);
    const [a, b] = broadcast.variants;
    if (!a || !b) throw new Error('sem variações');

    await json(await setState(broadcast.id, { status: 'sending' }), 200);
    expect(await drain(broadcast.id)).toBe('waiting');
    let current = await getBroadcast(broadcast.id);
    expect(current).toMatchObject({ status: 'sending', ab_state: 'waiting', recipients_count: 40 });
    let r = await report(broadcast.id);
    expect(r.funnel.sent).toBe(20);
    expect(r.variants.map((v) => [v.label, v.sent])).toEqual([
      ['A', 10],
      ['B', 10],
    ]);
    expect(h.queue.deferred.at(-1)).toMatchObject({ name: QUEUES.broadcastAbDecide });

    // B abre mais.
    await h.db.execute(
      sql`UPDATE messages SET opened_at = now() WHERE id IN (SELECT id FROM messages WHERE variant_id = ${b.id}::uuid LIMIT 4)`,
    );
    await h.db.execute(
      sql`UPDATE messages SET opened_at = now() WHERE id IN (SELECT id FROM messages WHERE variant_id = ${a.id}::uuid LIMIT 1)`,
    );

    // Antes do fim da espera, a decisão se reagenda.
    await h.queue.runDeferred();
    expect((await getBroadcast(broadcast.id)).ab_state).toBe('waiting');
    expect(h.queue.deferred.at(-1)).toMatchObject({ name: QUEUES.broadcastAbDecide });

    const now = h.clock.now();
    h.clock.advanceMs(4 * 3_600_000 + 1000);
    try {
      await h.queue.runDeferred();
      current = await getBroadcast(broadcast.id);
      expect(current).toMatchObject({ ab_state: 'decided', winner_variant_id: b.id });
      expect(await drain(broadcast.id)).toBe('done');
    } finally {
      h.clock.set(now);
    }
    r = await report(broadcast.id);
    expect(r.funnel.sent).toBe(40);
    expect(r.variants.map((v) => [v.label, v.sent])).toEqual([
      ['A', 10],
      ['B', 30],
    ]);
  });

  it('escolha manual da vencedora', async () => {
    const listId = await createList('A/B manual');
    await addContacts(
      listId,
      Array.from({ length: 10 }, (_, i) => ({ email: `man${String(i)}@cliente.test`, first_name: `M${String(i)}` })),
    );
    const broadcast = await createBroadcast({
      name: 'Manual',
      list_ids: [listId],
      variants: [{ template_id: templateId }, { template_id: templateBId }],
      ab_test: { sample_percent: 20, wait_hours: 1, metric: 'manual' },
    });
    await json(await setState(broadcast.id, { status: 'sending' }), 200);
    expect(await drain(broadcast.id)).toBe('waiting');
    const now = h.clock.now();
    h.clock.advanceMs(2 * 3_600_000);
    try {
      await h.queue.runDeferred();
      expect((await getBroadcast(broadcast.id)).ab_state).toBe('waiting');
      const a = broadcast.variants[0]?.id ?? '';
      const chosen = await json<Broadcast>(
        await owner.request({
          method: 'PUT',
          url: `/v1/broadcasts/${broadcast.id}/winner`,
          payload: { variant_id: a },
        }),
        200,
      );
      expect(chosen).toMatchObject({ ab_state: 'decided', winner_variant_id: a });
      expect(await drain(broadcast.id)).toBe('done');
    } finally {
      h.clock.set(now);
    }
    const r = await report(broadcast.id);
    expect(r.variants.map((v) => [v.label, v.sent])).toEqual([
      ['A', 9],
      ['B', 1],
    ]);
  });
});

describe('100 mil destinatários', () => {
  it('pausada no meio do lote e retomada: sai para todos, uma vez cada', async () => {
    const TOTAL = 100_000;
    const listId = await createList('Base grande');
    await h.db.execute(sql`
      WITH ws AS (SELECT workspace_id FROM lists WHERE id = ${listId}::uuid),
      inserted AS (
        INSERT INTO contacts (id, workspace_id, email, first_name)
        SELECT gen_random_uuid(), ws.workspace_id, 'pessoa' || g || '@base.test', 'Pessoa' || g
        FROM generate_series(1, ${TOTAL}) AS g, ws
        RETURNING id, workspace_id
      )
      INSERT INTO subscriptions (list_id, contact_id, workspace_id, status, source)
      SELECT ${listId}::uuid, id, workspace_id, 'active', 'import' FROM inserted`);
    // Ritmo alto (o teste mede a fila, não o limitador).
    await h.db.execute(
      sql`UPDATE silo_settings SET settings = jsonb_set(settings, '{sending_rate_per_second}', '1000000')`,
    );
    h.services.limiter.setRate(1_000_000);

    const delivered = new Map<string, number>();
    let pauseAt = Math.floor(TOTAL * 0.31234);
    const pauseTarget = pauseAt;
    const broadcast = await createBroadcast({
      name: 'Grande',
      list_ids: [listId],
      variants: [{ template_id: templateId }],
    });
    const original = h.services.runtime.adapter;
    h.services.runtime.adapter = {
      provider: 'contador',
      send: async (email) => {
        const to = email.to[0]?.email ?? '';
        delivered.set(to, (delivered.get(to) ?? 0) + 1);
        if (delivered.size === pauseAt) {
          pauseAt = -1;
          // Pausa enquanto o lote ainda está saindo.
          await json(await setState(broadcast.id, { status: 'paused' }), 200);
        }
        return { providerMessageId: `contador-${String(delivered.size)}-${to}` };
      },
    };
    const started = Date.now();
    try {
      await json(await setState(broadcast.id, { status: 'sending' }), 200);
      expect(await drain(broadcast.id)).toBe('stopped');
      const paused = await getBroadcast(broadcast.id);
      expect(paused.status).toBe('paused');
      const sentWhilePaused = delivered.size;
      expect(sentWhilePaused).toBeGreaterThanOrEqual(pauseTarget);
      expect(sentWhilePaused).toBeLessThan(pauseTarget + 100);
      // Pausada: nenhum lote sai.
      expect(await h.services.broadcasts.sendChunk(broadcast.id)).toBe('stopped');
      expect(delivered.size).toBe(sentWhilePaused);
      const midway = await report(broadcast.id);
      expect(midway.funnel.sent).toBe(sentWhilePaused);
      expect(midway.queue.pending).toBe(TOTAL - sentWhilePaused);

      await json(await setState(broadcast.id, { status: 'sending' }), 200);
      expect(await drain(broadcast.id)).toBe('done');
    } finally {
      h.services.runtime.adapter = original;
    }
    const elapsed = Date.now() - started;
    expect(delivered.size).toBe(TOTAL);
    expect([...delivered.values()].every((n) => n === 1)).toBe(true);
    const r = await report(broadcast.id);
    expect(r).toMatchObject({ recipients: TOTAL, queue: { pending: 0, failed: 0, skipped: 0 } });
    expect(r.funnel.sent).toBe(TOTAL);
    expect((await getBroadcast(broadcast.id)).status).toBe('completed');
    // Medido em dev (Windows + Docker Desktop): cerca de 2 min; o limite pega regressão de desempenho.
    process.stdout.write(
      `\n[medição] campanha de ${String(TOTAL)} destinatários com pausa e retomada: ${(elapsed / 1000).toFixed(1)} s\n`,
    );
    expect(elapsed).toBeLessThan(400_000);
  }, 900_000);
});
