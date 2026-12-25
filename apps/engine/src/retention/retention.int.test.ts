/**
 * Retenção de dados (seção 5.13) com relógio fixo: apaga exatamente o que passou do prazo e nada além.
 * Os dados são gravados direto no banco com datas conhecidas; o job roda uma vez e conferimos linha a linha.
 */
import { uuidv7 } from '@argos/shared/ids';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  aiConversations,
  automations,
  contactEvents,
  contacts,
  customEvents,
  journeys,
  lists,
  messages,
  subscriptions,
  users,
  workspaces,
} from '../db/schema.ts';
import { startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';

const NOW = '2026-12-20T12:00:00Z';
const DAY = 86_400_000;

let h: EngineHarness;
let owner: ConsoleClient;

beforeAll(async () => {
  h = await startEngineHarness({ now: NOW });
  owner = await h.setupOwner();
}, 120_000);

afterAll(async () => {
  await h.close();
});

const ago = (days: number) => new Date(new Date(NOW).getTime() - days * DAY);

async function contact(workspaceId: string, email: string, createdDaysAgo: number, updatedDaysAgo = createdDaysAgo) {
  const id = uuidv7();
  await h.db
    .insert(contacts)
    .values({ id, workspaceId, email, createdAt: ago(createdDaysAgo), updatedAt: ago(updatedDaysAgo) });
  return id;
}

async function message(workspaceId: string, contactId: string | null, daysAgo: number, status: 'delivered' | 'queued') {
  const id = uuidv7();
  await h.db.insert(messages).values({
    id,
    workspaceId,
    stream: 'marketing',
    contactId,
    fromEmail: 'news@cliente.test',
    toEmail: 'x@cliente.test',
    subject: 'Novidades',
    status,
    createdAt: ago(daysAgo),
  });
  return id;
}

const exists = async (table: typeof messages | typeof contacts | typeof contactEvents, id: string) =>
  (await h.db.select({ id: table.id }).from(table).where(eq(table.id, id))).length === 1;

it('apaga o que passou do prazo, respeita o limite do plano e não toca no resto', async () => {
  const ws = owner.workspaceId;
  // Workspace sem retenção configurada: nada dele pode sumir (exceto mensagens, pelo plano).
  const other = uuidv7();
  await h.db.insert(workspaces).values({ id: other, name: 'Outro' });

  // O workspace escolhe 365 dias para mensagens; o plano permite 30: vale 30.
  const update = await owner.request({
    method: 'PUT',
    url: '/v1/workspace/retention',
    payload: {
      messages_days: 365,
      contact_events_days: 60,
      custom_events_days: 60,
      journeys_days: 30,
      ai_conversations_days: 30,
      inactive_contacts_days: 90,
    },
  });
  expect(update.statusCode, update.body).toBe(200);
  expect(update.json<{ effective_messages_days: number; plan_messages_days: number }>()).toMatchObject({
    effective_messages_days: 30,
    plan_messages_days: 30,
  });

  // --- Contatos -------------------------------------------------------------------------------
  const list = uuidv7();
  await h.db.insert(lists).values({ id: list, workspaceId: ws, name: 'Newsletter' });
  const inactive = await contact(ws, 'inativo@cliente.test', 100);
  const leftList = await contact(ws, 'saiu@cliente.test', 100);
  await h.db
    .insert(subscriptions)
    .values({ listId: list, contactId: leftList, workspaceId: ws, status: 'unsubscribed', source: 'api' });
  const subscribed = await contact(ws, 'inscrito@cliente.test', 100);
  await h.db
    .insert(subscriptions)
    .values({ listId: list, contactId: subscribed, workspaceId: ws, status: 'active', source: 'api' });
  const recentMessage = await contact(ws, 'recebeu@cliente.test', 100);
  const recentEvent = await contact(ws, 'evento@cliente.test', 100);
  const newContact = await contact(ws, 'novo@cliente.test', 10);
  const edited = await contact(ws, 'editado@cliente.test', 100, 5);
  const otherOld = await contact(other, 'antigo@outro.test', 400);

  // --- Mensagens --------------------------------------------------------------------------------
  const msgOld = await message(ws, null, 31, 'delivered');
  const msgRecent = await message(ws, recentMessage, 10, 'delivered');
  const msgQueued = await message(ws, null, 40, 'queued');
  const msgOtherOld = await message(other, null, 31, 'delivered'); // plano vale para todos
  const msgOtherRecent = await message(other, null, 29, 'delivered');

  // --- Linha do tempo e eventos ---------------------------------------------------------------------
  const eventOld = uuidv7();
  const eventRecent = uuidv7();
  const eventOther = uuidv7();
  await h.db.insert(contactEvents).values([
    { id: eventOld, workspaceId: ws, contactId: subscribed, kind: 'contact.updated', occurredAt: ago(61) },
    { id: eventRecent, workspaceId: ws, contactId: subscribed, kind: 'contact.updated', occurredAt: ago(59) },
    { id: eventOther, workspaceId: other, contactId: otherOld, kind: 'contact.updated', occurredAt: ago(400) },
  ]);
  const customOld = uuidv7();
  const customRecent = uuidv7();
  await h.db.insert(customEvents).values([
    { id: customOld, workspaceId: ws, contactId: subscribed, name: 'compra', occurredAt: ago(61) },
    { id: customRecent, workspaceId: ws, contactId: recentEvent, name: 'compra', occurredAt: ago(10) },
  ]);

  // --- Jornadas e conversas de IA ------------------------------------------------------------------
  const automation = uuidv7();
  await h.db.insert(automations).values({
    id: automation,
    workspaceId: ws,
    name: 'Boas-vindas',
    trigger: { kind: 'list_joined', list_id: list },
    graph: { start: null, nodes: [] },
  });
  const journey = (status: 'completed' | 'active', finishedDaysAgo: number | null, key: string) => ({
    id: uuidv7(),
    workspaceId: ws,
    automationId: automation,
    contactId: subscribed,
    status,
    nextRunAt: ago(40),
    dedupeKey: key,
    enteredAt: ago(40),
    finishedAt: finishedDaysAgo === null ? null : ago(finishedDaysAgo),
  });
  const journeyOld = journey('completed', 31, 'a');
  const journeyRecent = journey('completed', 29, 'b');
  const journeyActive = journey('active', null, 'c');
  await h.db.insert(journeys).values([journeyOld, journeyRecent, journeyActive]);

  const [user] = await h.db.select({ id: users.id }).from(users).limit(1);
  const convOld = uuidv7();
  const convRecent = uuidv7();
  await h.db.insert(aiConversations).values([
    { id: convOld, workspaceId: ws, userId: user?.id ?? '', title: 'Antiga', updatedAt: ago(31) },
    { id: convRecent, workspaceId: ws, userId: user?.id ?? '', title: 'Recente', updatedAt: ago(29) },
  ]);

  // --- Executa ----------------------------------------------------------------------------------
  const result = await h.services.retention.apply();
  expect(result).toEqual({
    messages: 2,
    contactEvents: 1,
    customEvents: 1,
    journeys: 1,
    aiConversations: 1,
    inactiveContacts: 2,
  });

  expect(await exists(messages, msgOld)).toBe(false);
  expect(await exists(messages, msgOtherOld)).toBe(false);
  for (const id of [msgRecent, msgQueued, msgOtherRecent]) expect(await exists(messages, id)).toBe(true);

  expect(await exists(contactEvents, eventOld)).toBe(false);
  expect(await exists(contactEvents, eventRecent)).toBe(true);
  expect(await exists(contactEvents, eventOther)).toBe(true);

  const customLeft = await h.db
    .select({ id: customEvents.id })
    .from(customEvents)
    .where(inArray(customEvents.id, [customOld, customRecent]));
  expect(customLeft.map((r) => r.id)).toEqual([customRecent]);

  const journeysLeft = await h.db.select({ id: journeys.id }).from(journeys);
  expect(journeysLeft.map((r) => r.id).sort()).toEqual([journeyRecent.id, journeyActive.id].sort());

  const convLeft = await h.db.select({ id: aiConversations.id }).from(aiConversations);
  expect(convLeft.map((r) => r.id)).toEqual([convRecent]);

  expect(await exists(contacts, inactive)).toBe(false);
  expect(await exists(contacts, leftList)).toBe(false);
  for (const id of [subscribed, recentMessage, recentEvent, newContact, edited, otherOld]) {
    expect(await exists(contacts, id)).toBe(true);
  }
  // Quem saiu da lista continua suprimido depois de apagado (não volta numa importação).
  const state = await h.services.suppressions.stateForMany(h.db, ws, ['saiu@cliente.test']);
  expect(state.get('saiu@cliente.test')?.lists.has(list)).toBe(true);

  // Rodar de novo no mesmo instante não apaga mais nada.
  expect(await h.services.retention.apply()).toEqual({
    messages: 0,
    contactEvents: 0,
    customEvents: 0,
    journeys: 0,
    aiConversations: 0,
    inactiveContacts: 0,
  });
});

it('sem permissão de configurações, não muda a retenção', async () => {
  const key = await owner.request({
    method: 'POST',
    url: '/v1/api-keys',
    payload: { name: 'leitura', permissions: ['settings.read'] },
  });
  const secret = key.json<{ secret: string }>().secret;
  const read = await h.withKey(secret, { method: 'GET', url: '/v1/workspace/retention' });
  expect(read.statusCode).toBe(200);
  const write = await h.withKey(secret, {
    method: 'PUT',
    url: '/v1/workspace/retention',
    payload: { messages_days: 5 },
  });
  expect(write.statusCode).toBe(403);
});
