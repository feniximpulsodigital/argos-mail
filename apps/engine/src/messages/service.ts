/**
 * Mensagens (seção 5.6 a 5.9): fila durável por mensagem, com o conteúdo já renderizado por
 * destinatário, histórico filtrável e linha do tempo de eventos (envio, entrega, bounce, abertura...).
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, gte, ilike, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import {
  messageEvents,
  messagePayloads,
  messages,
  type MessageEventKind,
  type MessageStatus,
  type MessageStream,
  type StoredAttachment,
} from '../db/schema.ts';
import { QUEUES, type JobQueue } from '../jobs/queue.ts';
import type { SiloKeys } from '../security/keys.ts';
import { applyTracking } from '../sending/tracking.ts';
import { emitMessageEvent } from '../webhooks/outbox.ts';

export type MessageRow = typeof messages.$inferSelect;

export const messageQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: z
    .enum(['queued', 'sent', 'delivered', 'bounced', 'complained', 'rejected', 'failed', 'suppressed'])
    .optional(),
  stream: z.enum(['transactional', 'marketing', 'system']).optional(),
  /** Busca pelo destinatário ou pelo assunto. */
  q: z.string().trim().max(200).optional(),
  contact_id: z.uuid().optional(),
  notification_id: z.uuid().optional(),
  since: z.iso.datetime().optional(),
});

export function serializeMessage(row: MessageRow) {
  return {
    id: row.id,
    stream: row.stream,
    status: row.status,
    external_id: row.externalId,
    contact_id: row.contactId,
    notification_id: row.notificationId,
    template_id: row.templateId,
    template_version: row.templateVersion,
    from: { email: row.fromEmail, name: row.fromName },
    reply_to: row.replyTo,
    to: row.toEmail,
    subject: row.subject,
    error: row.error,
    attempts: row.attempts,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    sent_at: row.sentAt?.toISOString() ?? null,
    delivered_at: row.deliveredAt?.toISOString() ?? null,
    opened_at: row.openedAt?.toISOString() ?? null,
    clicked_at: row.clickedAt?.toISOString() ?? null,
    bounced_at: row.bouncedAt?.toISOString() ?? null,
    complained_at: row.complainedAt?.toISOString() ?? null,
    failed_at: row.failedAt?.toISOString() ?? null,
  };
}

export interface EnqueueInput {
  /** Id escolhido antes (o link de descadastro já leva o id da mensagem). */
  id?: string;
  workspaceId: string;
  stream: MessageStream;
  contactId: string | null;
  toEmail: string;
  from: { email: string; name: string | null };
  replyTo: string | null;
  cc?: readonly string[];
  bcc?: readonly string[];
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  attachments?: readonly StoredAttachment[];
  metadata?: Record<string, unknown>;
  externalId?: string | null;
  notificationId?: string | null;
  templateId?: string | null;
  templateVersion?: number | null;
  tracking: { opens: boolean; clicks: boolean; baseUrl: string; untracked?: readonly string[] };
  /** Já nasce sem envio (contato suprimido): fica no histórico com o motivo. */
  suppressedReason?: string;
}

export interface MessagesDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  queue: JobQueue;
}

export async function addMessageEvent(
  db: DbExecutor,
  message: Pick<MessageRow, 'id' | 'workspaceId'>,
  kind: MessageEventKind,
  data: Record<string, unknown> | null,
  occurredAt: Date,
): Promise<void> {
  await db.insert(messageEvents).values({
    id: uuidv7(),
    messageId: message.id,
    workspaceId: message.workspaceId,
    kind,
    data,
    occurredAt,
  });
  await emitMessageEvent(db, message, kind, data, occurredAt);
}

export function queueFor(stream: MessageStream) {
  return stream === 'marketing' ? QUEUES.sendMarketing : QUEUES.sendTransactional;
}

export class MessagesService {
  readonly #deps: MessagesDeps;

  constructor(deps: MessagesDeps) {
    this.#deps = deps;
  }

  async byExternalId(workspaceId: string, externalId: string): Promise<MessageRow | null> {
    const row = await this.#deps.db.query.messages.findFirst({
      where: and(eq(messages.workspaceId, workspaceId), eq(messages.externalId, externalId)),
    });
    return row ?? null;
  }

  /**
   * Grava a mensagem e o conteúdo e põe na fila. Com `externalId`, a unicidade no banco garante um
   * só envio mesmo com chamadas simultâneas: quem perde a corrida recebe a mensagem que já existe.
   */
  async enqueue(input: EnqueueInput): Promise<{ message: MessageRow; created: boolean }> {
    const { db, clock, keys } = this.#deps;
    const id = input.id ?? uuidv7();
    const tracked = applyTracking(keys, input.html, {
      messageId: id,
      baseUrl: input.tracking.baseUrl,
      opens: input.tracking.opens,
      clicks: input.tracking.clicks,
      ...(input.tracking.untracked ? { untracked: input.tracking.untracked } : {}),
    });
    const now = clock.now();
    const status: MessageStatus = input.suppressedReason ? 'suppressed' : 'queued';
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(messages)
        .values({
          id,
          workspaceId: input.workspaceId,
          stream: input.stream,
          contactId: input.contactId,
          notificationId: input.notificationId ?? null,
          templateId: input.templateId ?? null,
          templateVersion: input.templateVersion ?? null,
          externalId: input.externalId ?? null,
          fromEmail: input.from.email,
          fromName: input.from.name,
          replyTo: input.replyTo,
          toEmail: input.toEmail,
          subject: input.subject,
          status,
          error: input.suppressedReason ?? null,
          trackOpens: input.tracking.opens,
          trackClicks: input.tracking.clicks,
          metadata: input.metadata ?? {},
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!row) return null;
      if (status === 'queued') {
        await tx.insert(messagePayloads).values({
          messageId: id,
          html: tracked.html,
          text: input.text,
          cc: [...(input.cc ?? [])],
          bcc: [...(input.bcc ?? [])],
          headers: input.headers ?? {},
          links: tracked.links,
          attachmentsEnc:
            input.attachments && input.attachments.length > 0
              ? keys.secretBox.encrypt(JSON.stringify(input.attachments))
              : null,
        });
      }
      return row;
    });
    if (!created) {
      const existing = input.externalId ? await this.byExternalId(input.workspaceId, input.externalId) : null;
      if (!existing) throw new Error('mensagem em conflito não encontrada');
      return { message: existing, created: false };
    }
    if (status === 'queued') await this.#deps.queue.send(queueFor(input.stream), { message_id: id });
    return { message: created, created: true };
  }

  async find(workspaceId: string, id: string): Promise<MessageRow> {
    const row = await this.#deps.db.query.messages.findFirst({
      where: and(eq(messages.id, id), eq(messages.workspaceId, workspaceId)),
    });
    if (!row) throw problems.notFound('Mensagem não encontrada.');
    return row;
  }

  async list(actor: Actor, query: z.infer<typeof messageQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'analytics.read');
    const term = query.q ? `%${query.q.replace(/[%_\\]/g, '\\$&')}%` : null;
    const rows = await this.#deps.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, workspaceId),
          query.cursor ? lt(messages.id, query.cursor) : undefined,
          query.status ? eq(messages.status, query.status) : undefined,
          query.stream ? eq(messages.stream, query.stream) : undefined,
          query.contact_id ? eq(messages.contactId, query.contact_id) : undefined,
          query.notification_id ? eq(messages.notificationId, query.notification_id) : undefined,
          query.since ? gte(messages.createdAt, new Date(query.since)) : undefined,
          term ? or(ilike(messages.toEmail, term), ilike(messages.subject, term)) : undefined,
        ),
      )
      .orderBy(desc(messages.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(serializeMessage),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'analytics.read');
    const row = await this.find(workspaceId, id);
    const events = await this.#deps.db
      .select()
      .from(messageEvents)
      .where(eq(messageEvents.messageId, id))
      .orderBy(messageEvents.occurredAt);
    const payload = await this.#deps.db.query.messagePayloads.findFirst({
      where: eq(messagePayloads.messageId, id),
      columns: { html: true, text: true, cc: true, bcc: true },
    });
    return {
      ...serializeMessage(row),
      cc: payload?.cc ?? [],
      bcc: payload?.bcc ?? [],
      html: payload?.html ?? null,
      text: payload?.text ?? null,
      events: events.map((event) => ({
        kind: event.kind,
        data: event.data,
        occurred_at: event.occurredAt.toISOString(),
      })),
    };
  }

  /** Totais por situação desde uma data (painel de saúde e relatórios). */
  async totals(workspaceId: string | null, since: Date) {
    const rows = await this.#deps.db
      .select({ status: messages.status, n: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(workspaceId ? eq(messages.workspaceId, workspaceId) : undefined, gte(messages.createdAt, since)))
      .groupBy(messages.status);
    const by = Object.fromEntries(rows.map((row) => [row.status, row.n])) as Partial<Record<MessageStatus, number>>;
    const [opens] = await this.#deps.db
      .select({ opened: sql<number>`count(*) filter (where ${messages.openedAt} is not null)::int` })
      .from(messages)
      .where(and(workspaceId ? eq(messages.workspaceId, workspaceId) : undefined, gte(messages.createdAt, since)));
    // "Enviado" = aceito pelo provedor: tudo que passou de `sent` (entregue, bounce, reclamação).
    const accepted = (by.sent ?? 0) + (by.delivered ?? 0) + (by.bounced ?? 0) + (by.complained ?? 0);
    return {
      accepted,
      delivered: (by.delivered ?? 0) + (by.complained ?? 0),
      bounced: by.bounced ?? 0,
      complained: by.complained ?? 0,
      rejected: by.rejected ?? 0,
      failed: by.failed ?? 0,
      suppressed: by.suppressed ?? 0,
      queued: by.queued ?? 0,
      opened: opens?.opened ?? 0,
    };
  }
}
