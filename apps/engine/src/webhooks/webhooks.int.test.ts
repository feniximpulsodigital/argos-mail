/**
 * Webhooks de saída (seção 5.12) contra PostgreSQL real e um servidor HTTP local. O que se prova aqui:
 *
 * - a entrega não duplica com dois workers concorrentes (SKIP LOCKED + trava);
 * - URL para metadata da nuvem é recusada sempre; IP privado, com a política estrita;
 * - corpo assinado com HMAC; segredo só na criação e na rotação;
 * - filtro por lista; backoff; 410 e falhas sustentadas desativam o endpoint com o motivo.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemActor } from '../access/permissions.ts';
import { webhookDeliveries, webhookEndpoints } from '../db/schema.ts';
import { STRICT_POLICY } from '../security/outbound.ts';
import {
  bootstrapBody,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  startEngineHarness,
  type ConsoleClient,
  type EngineHarness,
} from '../testing/harness.ts';
import { signWebhook, WebhooksService } from './service.ts';

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let h: EngineHarness;
let owner: ConsoleClient;
let server: Server;
let base = '';
const received: Received[] = [];

function startServer(): Promise<void> {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const path = request.url ?? '/';
      received.push({ path, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
      const status = path.startsWith('/gone') ? 410 : path.startsWith('/fail') ? 500 : 200;
      const delay = path.startsWith('/slow') ? 30 : 0;
      setTimeout(() => {
        response.writeHead(status, { 'content-type': 'text/plain' }).end(status === 200 ? 'ok' : 'erro');
      }, delay);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      resolve();
    });
  });
}

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
  await startServer();
}, 120_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await h.close();
});

interface EndpointOut {
  id: string;
  status: string;
  disabled_reason: string | null;
  secret?: string;
}

async function createEndpoint(payload: Record<string, unknown>) {
  const response = await owner.request({ method: 'POST', url: '/v1/webhook-endpoints', payload });
  return response;
}

async function endpoint(path: string, events: string[], extra: Record<string, unknown> = {}) {
  const response = await createEndpoint({ url: `${base}${path}`, events, ...extra });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<EndpointOut & { secret: string }>();
}

async function removeEndpoint(id: string) {
  expect((await owner.request({ method: 'DELETE', url: `/v1/webhook-endpoints/${id}` })).statusCode).toBe(204);
}

async function createContact(email: string): Promise<string> {
  const response = await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

const at = (path: string) => received.filter((r) => r.path === path);

describe('cadastro', () => {
  it('respeita o limite do plano e mostra o segredo só na criação', async () => {
    const first = await endpoint('/limite', ['contact.created']);
    expect(first.secret).toMatch(/^whsec_/);
    const second = await createEndpoint({ url: `${base}/limite2`, events: ['contact.created'] });
    expect(second.statusCode).toBe(422);
    expect(second.json<{ resource: string }>().resource).toBe('webhook_endpoints');

    const read = await owner.request({ method: 'GET', url: `/v1/webhook-endpoints/${first.id}` });
    expect(read.json<Record<string, unknown>>()).not.toHaveProperty('secret');
    expect(read.body).not.toContain(first.secret);
    await removeEndpoint(first.id);

    // Daqui em diante, um plano com mais endpoints.
    const body = bootstrapBody();
    const limits = await h.signed('PUT', '/internal/limits', {
      ...body.settings,
      limits: { ...body.settings.limits, webhook_endpoints: 50 },
    });
    expect(limits.statusCode, limits.body).toBe(200);
  });

  it('recusa URL de metadata da nuvem mesmo com redes privadas liberadas (dev)', async () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'ftp://exemplo.com/hook',
      'https://usuario:senha@exemplo.com/hook',
    ]) {
      const response = await createEndpoint({ url, events: ['contact.created'] });
      expect(response.statusCode, url).toBe(422);
    }
  });

  it('com a política de produção, recusa IP privado, loopback e nomes locais', async () => {
    const strict = new WebhooksService({
      db: h.db,
      clock: h.clock,
      keys: h.services.keys,
      usage: h.services.usage,
      outbound: STRICT_POLICY,
    });
    const actor = systemActor('teste', owner.workspaceId);
    for (const url of [
      'http://10.0.0.5/hook',
      'http://127.0.0.1:8080/hook',
      'http://[::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://192.168.1.10/hook',
      'http://localhost/hook',
      'http://servico.internal/hook',
      'http://169.254.169.254/latest/meta-data/',
    ]) {
      await expect(strict.create(actor, { url, events: ['contact.created'] }), url).rejects.toMatchObject({
        problem: { status: 422 },
      });
    }
    const ok = await strict.create(actor, { url: 'https://hooks.exemplo.com/argos', events: ['contact.created'] });
    expect(ok.status).toBe('active');
    await strict.remove(actor, ok.id);
  });
});

describe('entrega', () => {
  it('entrega assinada com HMAC, com os cabeçalhos e o contato', async () => {
    const ep = await endpoint('/assinado', ['contact.created']);
    const contactId = await createContact('assinado@cliente.test');
    expect(await h.services.webhooks.deliverDue()).toBeGreaterThanOrEqual(1);
    const [got] = at('/assinado');
    expect(got).toBeDefined();
    if (!got) return;
    const timestamp = String(got.headers['x-argos-timestamp']);
    expect(got.headers['x-argos-signature']).toBe(signWebhook(ep.secret, timestamp, got.body));
    expect(got.headers['x-argos-event']).toBe('contact.created');
    expect(got.headers['content-type']).toBe('application/json');
    const payload = JSON.parse(got.body) as {
      type: string;
      id: string;
      data: { contact: { id: string; email: string } };
    };
    expect(payload.type).toBe('contact.created');
    expect(payload.id).toBe(got.headers['x-argos-event-id']);
    expect(payload.data.contact).toMatchObject({ id: contactId, email: 'assinado@cliente.test' });

    const history = await owner.request({ method: 'GET', url: `/v1/webhook-endpoints/${ep.id}/deliveries` });
    const [delivery] = history.json<{ data: { status: string; response_status: number; attempts: number }[] }>().data;
    expect(delivery).toMatchObject({ status: 'succeeded', response_status: 200, attempts: 1 });

    // Rotação: o segredo novo aparece uma vez e passa a assinar.
    const rotated = await owner.request({ method: 'POST', url: `/v1/webhook-endpoints/${ep.id}/secret` });
    const { secret } = rotated.json<{ secret: string }>();
    expect(secret).not.toBe(ep.secret);
    const test = await owner.request({ method: 'POST', url: `/v1/webhook-endpoints/${ep.id}/test-deliveries` });
    expect(test.statusCode).toBe(201);
    expect(test.json<{ status: string; event_type: string }>()).toMatchObject({
      status: 'succeeded',
      event_type: 'webhook.test',
    });
    const last = at('/assinado').at(-1);
    expect(last?.headers['x-argos-signature']).toBe(
      signWebhook(secret, String(last?.headers['x-argos-timestamp']), last?.body ?? ''),
    );
    await removeEndpoint(ep.id);
  });

  it('filtro por lista: só contatos da lista e a inscrição nela', async () => {
    const list = await owner.request({ method: 'POST', url: '/v1/lists', payload: { name: 'Clientes VIP' } });
    const listId = list.json<{ id: string }>().id;
    const ep = await endpoint('/lista', ['contact.updated', 'contact.subscribed', 'contact.unsubscribed'], {
      list_id: listId,
    });
    const outside = await createContact('fora@cliente.test');
    const inside = await createContact('dentro@cliente.test');
    const sub = await owner.request({
      method: 'POST',
      url: `/v1/lists/${listId}/subscriptions`,
      payload: { contact_id: inside },
    });
    expect(sub.statusCode, sub.body).toBe(201);
    for (const id of [outside, inside]) {
      await owner.request({ method: 'PATCH', url: `/v1/contacts/${id}`, payload: { first_name: 'Novo' } });
    }
    await owner.request({ method: 'DELETE', url: `/v1/lists/${listId}/subscriptions/${inside}` });
    await h.services.webhooks.deliverDue();
    const events = at('/lista').map((r) => {
      const body = JSON.parse(r.body) as { type: string; data: { contact: { id: string } } };
      return `${body.type}:${body.data.contact.id === inside ? 'dentro' : 'fora'}`;
    });
    expect(events.sort()).toEqual([
      'contact.subscribed:dentro',
      'contact.unsubscribed:dentro',
      'contact.updated:dentro',
    ]);
    await removeEndpoint(ep.id);
  });

  it('não duplica com dois workers concorrentes', async () => {
    const ep = await endpoint('/slow', ['contact.created']);
    for (let i = 0; i < 30; i++) await createContact(`concorrente${String(i)}@cliente.test`);
    const [a, b] = await Promise.all([
      h.services.webhooks.deliverDue({ batch: 4 }),
      h.services.webhooks.deliverDue({ batch: 4 }),
    ]);
    expect(a + b).toBe(30);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    const ids = at('/slow').map((r) => String(r.headers['x-argos-delivery']));
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    const rows = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id));
    expect(rows.every((r) => r.status === 'succeeded' && r.attempts === 1)).toBe(true);
    expect(await h.services.webhooks.deliverDue()).toBe(0);
    await removeEndpoint(ep.id);
  });

  it('falha tenta de novo com backoff; reenvio manual volta para a fila', async () => {
    const ep = await endpoint('/fail-backoff', ['contact.created']);
    await createContact('backoff@cliente.test');
    await h.services.webhooks.deliverDue();
    const [first] = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id));
    expect(first).toMatchObject({ status: 'pending', attempts: 1, responseStatus: 500 });
    expect(first?.nextAttemptAt.getTime()).toBe(h.clock.now().getTime() + 60_000);

    expect(await h.services.webhooks.deliverDue()).toBe(0); // ainda não venceu
    h.clock.advanceMs(61_000);
    await h.services.webhooks.deliverDue();
    const [second] = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id));
    expect(second).toMatchObject({ status: 'pending', attempts: 2 });
    expect(second?.nextAttemptAt.getTime()).toBe(h.clock.now().getTime() + 5 * 60_000);

    // Desligar o endpoint cancela o que estava na fila; reenviar exige reativar.
    await owner.request({ method: 'PATCH', url: `/v1/webhook-endpoints/${ep.id}`, payload: { status: 'disabled' } });
    const [canceled] = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id));
    expect(canceled?.status).toBe('canceled');
    const blocked = await owner.request({
      method: 'POST',
      url: `/v1/webhook-endpoints/${ep.id}/deliveries/${String(canceled?.id)}/attempts`,
    });
    expect(blocked.statusCode).toBe(409);
    await owner.request({ method: 'PATCH', url: `/v1/webhook-endpoints/${ep.id}`, payload: { status: 'active' } });
    const again = await owner.request({
      method: 'POST',
      url: `/v1/webhook-endpoints/${ep.id}/deliveries/${String(canceled?.id)}/attempts`,
    });
    expect(again.statusCode).toBe(202);
    expect(again.json<{ status: string }>().status).toBe('pending');
    await removeEndpoint(ep.id);
  });

  it('410 desativa o endpoint na hora e cancela a fila dele', async () => {
    const ep = await endpoint('/gone', ['contact.created']);
    await createContact('gone1@cliente.test');
    await createContact('gone2@cliente.test');
    await h.services.webhooks.deliverDue({ batch: 1 });
    const row = await h.db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, ep.id) });
    expect(row).toMatchObject({ status: 'disabled', disabledReason: 'gone' });
    const deliveries = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id));
    expect(deliveries.map((d) => d.status).sort()).toEqual(['canceled', 'failed']);
    expect(at('/gone')).toHaveLength(1);
    // Endpoint desativado não recebe eventos novos.
    await createContact('gone3@cliente.test');
    expect(await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, ep.id))).toHaveLength(2);
    await removeEndpoint(ep.id);
  });

  it('falhas sustentadas (10 seguidas por 24 h) desativam com o motivo', async () => {
    const ep = await endpoint('/fail-sustained', ['contact.created']);
    for (let i = 0; i < 10; i++) await createContact(`falha${String(i)}@cliente.test`);
    await h.services.webhooks.deliverDue();
    let row = await h.db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, ep.id) });
    expect(row).toMatchObject({ status: 'active', consecutiveFailures: 10 });

    h.clock.advanceMs(25 * 3_600_000);
    owner = await h.login(OWNER_EMAIL, OWNER_PASSWORD); // a sessão do console venceu no meio do caminho
    await h.services.webhooks.deliverDue({ batch: 1 });
    row = await h.db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, ep.id) });
    expect(row).toMatchObject({ status: 'disabled', disabledReason: 'failures' });
    const read = await owner.request({ method: 'GET', url: `/v1/webhook-endpoints/${ep.id}` });
    expect(read.json<EndpointOut>()).toMatchObject({ status: 'disabled', disabled_reason: 'failures' });
    await removeEndpoint(ep.id);
  });

  it('eventos de email: enviado e entregue', async () => {
    const ep = await endpoint('/email', ['email.sent', 'email.delivered']);
    const contactId = await createContact('email-hook@cliente.test');
    // Evento de mensagem gravado pelo mesmo caminho do envio.
    const { messages } = await import('../db/schema.ts');
    const { addMessageEvent } = await import('../messages/service.ts');
    const { uuidv7 } = await import('@argos/shared/ids');
    const id = uuidv7();
    await h.db.insert(messages).values({
      id,
      workspaceId: owner.workspaceId,
      stream: 'transactional',
      contactId,
      fromEmail: 'contato@cliente.test',
      toEmail: 'email-hook@cliente.test',
      subject: 'Pedido confirmado',
      status: 'sent',
    });
    await addMessageEvent(h.db, { id, workspaceId: owner.workspaceId }, 'sent', null, h.clock.now());
    await addMessageEvent(h.db, { id, workspaceId: owner.workspaceId }, 'delivered', null, h.clock.now());
    await addMessageEvent(h.db, { id, workspaceId: owner.workspaceId }, 'open', null, h.clock.now());
    await h.services.webhooks.deliverDue();
    const types = at('/email').map((r) => (JSON.parse(r.body) as { type: string }).type);
    expect(types.sort()).toEqual(['email.delivered', 'email.sent']);
    const body = JSON.parse(at('/email')[0]?.body ?? '{}') as { data: { message: { id: string; subject: string } } };
    expect(body.data.message).toMatchObject({ id, subject: 'Pedido confirmado' });
    await removeEndpoint(ep.id);
  });

  it('sem webhooks.read, a API recusa com 403', async () => {
    const key = await owner.request({
      method: 'POST',
      url: '/v1/api-keys',
      payload: { name: 'só contatos', permissions: ['contacts.read'] },
    });
    expect(key.statusCode, key.body).toBe(201);
    const secret = key.json<{ secret: string }>().secret;
    const denied = await h.withKey(secret, { method: 'GET', url: '/v1/webhook-endpoints' });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ required_permission: string }>().required_permission).toBe('webhooks.read');
  });
});
