/**
 * Emissão de eventos para os webhooks de saída (seção 5.12). Quem muda o dado chama estas funções
 * **dentro da mesma transação**: o evento entra na fila de saída (`webhook_deliveries`) junto com a
 * mudança, então nada se perde se o processo cair entre o commit e a entrega. A entrega em si é do
 * `WebhooksService` (worker com SKIP LOCKED).
 *
 * As funções não dependem de service nenhum (só do executor): podem ser chamadas de qualquer módulo
 * sem ciclo de dependência. Sem endpoint ativo interessado no tipo, custam uma consulta indexada.
 */
import { uuidv7 } from '@argos/shared/ids';
import { and, arrayContains, eq, inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db/client.ts';
import {
  contacts,
  type MessageEventKind,
  messages,
  segmentMembers,
  subscriptions,
  webhookDeliveries,
  webhookEndpoints,
} from '../db/schema.ts';

export const WEBHOOK_EVENT_TYPES = [
  'contact.created',
  'contact.updated',
  'contact.deleted',
  'contact.subscribed',
  'contact.unsubscribed',
  'email.sent',
  'email.delivered',
  'email.delayed',
  'email.opened',
  'email.clicked',
  'email.bounced',
  'email.soft_bounced',
  'email.complained',
  'email.rejected',
  'email.failed',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** O evento do botão "testar" (não é assinável; vai só para o endpoint testado). */
export const TEST_EVENT_TYPE = 'webhook.test';

const MESSAGE_EVENT_TYPES: Record<MessageEventKind, WebhookEventType> = {
  sent: 'email.sent',
  delivered: 'email.delivered',
  delivery_delay: 'email.delayed',
  open: 'email.opened',
  click: 'email.clicked',
  bounce: 'email.bounced',
  soft_bounce: 'email.soft_bounced',
  complaint: 'email.complained',
  reject: 'email.rejected',
  failed: 'email.failed',
  rendering_failure: 'email.failed',
};

type EndpointRow = typeof webhookEndpoints.$inferSelect;
type ContactRow = typeof contacts.$inferSelect;

interface PendingEvent {
  contactId: string | null;
  /** Evento de uma lista (inscrição): o filtro por lista compara direto. */
  listId: string | null;
  data: Record<string, unknown>;
}

/** Envelope enviado no corpo (o mesmo para todos os endpoints do evento). */
export function envelope(
  eventId: string,
  type: string,
  workspaceId: string,
  at: Date,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return { id: eventId, type, created_at: at.toISOString(), workspace_id: workspaceId, data };
}

/** O contato como sai no webhook (contrato público estável; não muda junto com a API). */
export function contactPayload(row: ContactRow): Record<string, unknown> {
  return {
    id: row.id,
    email: row.email,
    external_id: row.externalId,
    first_name: row.firstName,
    last_name: row.lastName,
    phone: row.phone,
    language: row.language,
    timezone: row.timezone,
    custom: row.custom,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

async function interested(executor: DbExecutor, workspaceId: string, type: WebhookEventType): Promise<EndpointRow[]> {
  return executor
    .select()
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.workspaceId, workspaceId),
        eq(webhookEndpoints.status, 'active'),
        arrayContains(webhookEndpoints.events, [type]),
      ),
    );
}

/** Contatos (dos informados) que passam no filtro do endpoint. */
async function passing(executor: DbExecutor, endpoint: EndpointRow, contactIds: string[]): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  if (endpoint.listId) {
    const rows = await executor
      .select({ id: subscriptions.contactId })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.listId, endpoint.listId),
          eq(subscriptions.status, 'active'),
          inArray(subscriptions.contactId, contactIds),
        ),
      );
    return new Set(rows.map((r) => r.id));
  }
  if (endpoint.segmentId) {
    const rows = await executor
      .select({ id: segmentMembers.contactId })
      .from(segmentMembers)
      .where(and(eq(segmentMembers.segmentId, endpoint.segmentId), inArray(segmentMembers.contactId, contactIds)));
    return new Set(rows.map((r) => r.id));
  }
  return new Set(contactIds);
}

async function enqueue(
  executor: DbExecutor,
  workspaceId: string,
  type: WebhookEventType,
  endpoints: EndpointRow[],
  events: PendingEvent[],
  at: Date,
): Promise<number> {
  const withIds = events.map((event) => ({ ...event, eventId: uuidv7() }));
  const contactIds = [...new Set(withIds.flatMap((e) => (e.contactId ? [e.contactId] : [])))];
  const rows: (typeof webhookDeliveries.$inferInsert)[] = [];
  for (const endpoint of endpoints) {
    const allowed = await passing(executor, endpoint, contactIds);
    for (const event of withIds) {
      const filtered = endpoint.listId !== null || endpoint.segmentId !== null;
      const ok =
        !filtered ||
        (endpoint.listId !== null && event.listId !== null
          ? event.listId === endpoint.listId
          : event.contactId !== null && allowed.has(event.contactId));
      if (!ok) continue;
      rows.push({
        id: uuidv7(),
        workspaceId,
        endpointId: endpoint.id,
        eventId: event.eventId,
        eventType: type,
        payload: envelope(event.eventId, type, workspaceId, at, event.data),
        status: 'pending',
        nextAttemptAt: at,
        createdAt: at,
      });
    }
  }
  for (let i = 0; i < rows.length; i += 1000) {
    await executor.insert(webhookDeliveries).values(rows.slice(i, i + 1000));
  }
  return rows.length;
}

/**
 * Contatos criados, atualizados ou apagados. No `contact.deleted`, chame **antes** de apagar (o
 * filtro por lista ou segmento olha o estado atual e o corpo leva o contato).
 */
export async function emitContactEvents(
  executor: DbExecutor,
  workspaceId: string,
  type: 'contact.created' | 'contact.updated' | 'contact.deleted',
  contactIds: readonly string[],
  at: Date,
  extra: Record<string, unknown> = {},
): Promise<number> {
  if (contactIds.length === 0) return 0;
  const endpoints = await interested(executor, workspaceId, type);
  if (endpoints.length === 0) return 0;
  const rows = await executor
    .select()
    .from(contacts)
    .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.id, [...contactIds])));
  return enqueue(
    executor,
    workspaceId,
    type,
    endpoints,
    rows.map((row) => ({ contactId: row.id, listId: null, data: { contact: contactPayload(row), ...extra } })),
    at,
  );
}

/** Inscrição confirmada (`contact.subscribed`) ou descadastro (`contact.unsubscribed`) numa lista. */
export async function emitSubscriptionEvents(
  executor: DbExecutor,
  workspaceId: string,
  type: 'contact.subscribed' | 'contact.unsubscribed',
  list: { id: string; name: string },
  contactIds: readonly string[],
  at: Date,
  source: string,
): Promise<number> {
  if (contactIds.length === 0) return 0;
  const endpoints = await interested(executor, workspaceId, type);
  if (endpoints.length === 0) return 0;
  const rows = await executor
    .select()
    .from(contacts)
    .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.id, [...contactIds])));
  return enqueue(
    executor,
    workspaceId,
    type,
    endpoints,
    rows.map((row) => ({
      contactId: row.id,
      listId: list.id,
      data: { contact: contactPayload(row), list: { id: list.id, name: list.name }, source },
    })),
    at,
  );
}

/** Evento de uma mensagem (enviada, entregue, aberta, clicada, bounce…). */
export async function emitMessageEvent(
  executor: DbExecutor,
  message: { id: string; workspaceId: string },
  kind: MessageEventKind,
  data: Record<string, unknown> | null,
  at: Date,
): Promise<number> {
  const type = MESSAGE_EVENT_TYPES[kind];
  const endpoints = await interested(executor, message.workspaceId, type);
  if (endpoints.length === 0) return 0;
  const [row] = await executor.select().from(messages).where(eq(messages.id, message.id));
  if (!row) return 0;
  return enqueue(
    executor,
    message.workspaceId,
    type,
    endpoints,
    [
      {
        contactId: row.contactId,
        listId: null,
        data: {
          message: messagePayload(row),
          ...(kind === 'rendering_failure' ? { reason: 'rendering_failure' } : {}),
          ...(data ?? {}),
        },
      },
    ],
    at,
  );
}

function messagePayload(row: typeof messages.$inferSelect) {
  return {
    id: row.id,
    stream: row.stream,
    to: row.toEmail,
    subject: row.subject,
    contact_id: row.contactId,
    broadcast_id: row.broadcastId,
    template_id: row.templateId,
    external_id: row.externalId,
    metadata: row.metadata,
  };
}

/** `email.sent` de um lote de mensagens gravado de uma vez (envio de campanha). */
export async function emitMessagesSent(
  executor: DbExecutor,
  workspaceId: string,
  sent: { id: string; providerMessageId: string | null }[],
  at: Date,
): Promise<number> {
  if (sent.length === 0) return 0;
  const endpoints = await interested(executor, workspaceId, MESSAGE_EVENT_TYPES.sent);
  if (endpoints.length === 0) return 0;
  const rows = await executor
    .select()
    .from(messages)
    .where(
      inArray(
        messages.id,
        sent.map((s) => s.id),
      ),
    );
  const provider = new Map(sent.map((s) => [s.id, s.providerMessageId]));
  return enqueue(
    executor,
    workspaceId,
    MESSAGE_EVENT_TYPES.sent,
    endpoints,
    rows.map((row) => ({
      contactId: row.contactId,
      listId: null,
      data: { message: messagePayload(row), provider_message_id: provider.get(row.id) ?? null },
    })),
    at,
  );
}
