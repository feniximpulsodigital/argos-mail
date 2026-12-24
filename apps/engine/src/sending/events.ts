/**
 * Retorno do SES (seção 5.6): eventos chegam pelo SNS direto no engine, com a assinatura validada.
 * Entrega, bounce (hard/soft), reclamação, rejeição e atraso viram eventos da mensagem; hard bounce e
 * reclamação suprimem o contato em todas as listas.
 */
import { isTrustedSnsUrl, SnsValidationError, type SnsVerifier } from '@argos/email';
import type { Clock } from '@argos/shared/dates';
import { problems } from '@argos/server-kit';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { addContactEvent } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database } from '../db/client.ts';
import { messages, snsReceipts, subscriptions } from '../db/schema.ts';
import { addMessageEvent, type MessageRow } from '../messages/service.ts';
import type { UsageService } from '../usage/service.ts';

/** Campos do evento do SES que usamos (o resto é ignorado). */
const recipient = z.object({ emailAddress: z.string(), diagnosticCode: z.string().optional() }).loose();
export const sesEventSchema = z
  .object({
    eventType: z.string(),
    mail: z.object({ messageId: z.string(), timestamp: z.string().optional() }).loose(),
    bounce: z
      .object({
        bounceType: z.string(),
        bounceSubType: z.string().optional(),
        bouncedRecipients: z.array(recipient).default([]),
        timestamp: z.string().optional(),
      })
      .loose()
      .optional(),
    complaint: z
      .object({
        complainedRecipients: z.array(recipient).default([]),
        complaintFeedbackType: z.string().optional(),
        timestamp: z.string().optional(),
      })
      .loose()
      .optional(),
    delivery: z.object({ timestamp: z.string().optional() }).loose().optional(),
    reject: z.object({ reason: z.string().optional() }).loose().optional(),
    deliveryDelay: z.object({ delayType: z.string().optional() }).loose().optional(),
    failure: z.object({ errorMessage: z.string().optional() }).loose().optional(),
  })
  .loose();
export type SesEvent = z.infer<typeof sesEventSchema>;

export interface SesEventsDeps {
  db: Database;
  clock: Clock;
  suppressions: Suppressions;
  usage: UsageService;
  /** Nulo = endpoint desligado (sem SES configurado). */
  verifier: SnsVerifier | null;
  /** Confirmação da assinatura do tópico (GET na SubscribeURL assinada). */
  fetch?: typeof fetch;
}

export type ReceiveOutcome = 'processed' | 'duplicate' | 'confirmed' | 'ignored';

function when(value: string | undefined, fallback: Date): Date {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? fallback : new Date(parsed);
}

export class SesEventsService {
  readonly #deps: SesEventsDeps;

  constructor(deps: SesEventsDeps) {
    this.#deps = deps;
  }

  get enabled(): boolean {
    return this.#deps.verifier !== null;
  }

  /** Corpo do POST do SNS (texto JSON). Assinatura inválida → 403. */
  async receive(payload: unknown): Promise<ReceiveOutcome> {
    const verifier = this.#deps.verifier;
    if (!verifier) throw problems.notFound('Eventos de envio não configurados.');
    let body: unknown = payload;
    if (typeof payload === 'string') {
      try {
        body = JSON.parse(payload);
      } catch {
        throw problems.badRequest('Corpo não é JSON.');
      }
    }
    let message;
    try {
      message = await verifier.verify(body);
    } catch (error) {
      if (error instanceof SnsValidationError) {
        throw problems.forbidden('sns.signature', error.message);
      }
      throw error;
    }
    const [fresh] = await this.#deps.db
      .insert(snsReceipts)
      .values({ messageId: message.MessageId, receivedAt: this.#deps.clock.now() })
      .onConflictDoNothing()
      .returning();
    if (!fresh) return 'duplicate';

    if (message.Type === 'SubscriptionConfirmation') {
      const url = message.SubscribeURL;
      if (!url || !isTrustedSnsUrl(url)) throw problems.forbidden('sns.signature', 'SubscribeURL inválida.');
      const response = await (this.#deps.fetch ?? fetch)(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        // Libera o recibo para o SNS tentar de novo.
        await this.#deps.db.delete(snsReceipts).where(eq(snsReceipts.messageId, message.MessageId));
        throw problems.serviceUnavailable('Não foi possível confirmar a assinatura do SNS.');
      }
      return 'confirmed';
    }
    if (message.Type !== 'Notification') return 'ignored';
    let event: SesEvent;
    try {
      event = sesEventSchema.parse(JSON.parse(message.Message));
    } catch {
      return 'ignored';
    }
    return (await this.apply(event)) ? 'processed' : 'ignored';
  }

  /** Aplica um evento do SES à mensagem correspondente. Devolve falso se a mensagem não é deste silo. */
  async apply(event: SesEvent): Promise<boolean> {
    const { db, clock } = this.#deps;
    const message = await db.query.messages.findFirst({ where: eq(messages.providerMessageId, event.mail.messageId) });
    if (!message) return false;
    const now = clock.now();
    switch (event.eventType) {
      case 'Send':
        return true;
      case 'Delivery': {
        const at = when(event.delivery?.timestamp, now);
        await db
          .update(messages)
          .set({ deliveredAt: at, ...(message.status === 'sent' ? { status: 'delivered' as const } : {}) })
          .where(eq(messages.id, message.id));
        await addMessageEvent(db, message, 'delivered', null, at);
        return true;
      }
      case 'Bounce': {
        const bounce = event.bounce;
        const at = when(bounce?.timestamp, now);
        const permanent = bounce?.bounceType === 'Permanent';
        const data = {
          type: bounce?.bounceType ?? null,
          sub_type: bounce?.bounceSubType ?? null,
          diagnostic: bounce?.bouncedRecipients[0]?.diagnosticCode ?? null,
        };
        if (!permanent) {
          await addMessageEvent(db, message, 'soft_bounce', data, at);
          return true;
        }
        await db
          .update(messages)
          .set({ status: 'bounced', bouncedAt: at, error: data.diagnostic ?? 'Bounce permanente.' })
          .where(eq(messages.id, message.id));
        await addMessageEvent(db, message, 'bounce', data, at);
        await this.#suppress(
          message,
          'bounced',
          bounce.bouncedRecipients.map((r) => r.emailAddress),
        );
        await this.#deps.usage.recordSending({ bounces: 1 });
        return true;
      }
      case 'Complaint': {
        const at = when(event.complaint?.timestamp, now);
        await db.update(messages).set({ status: 'complained', complainedAt: at }).where(eq(messages.id, message.id));
        await addMessageEvent(
          db,
          message,
          'complaint',
          { feedback_type: event.complaint?.complaintFeedbackType ?? null },
          at,
        );
        await this.#suppress(
          message,
          'complained',
          event.complaint?.complainedRecipients.map((r) => r.emailAddress) ?? [],
        );
        await this.#deps.usage.recordSending({ complaints: 1 });
        return true;
      }
      case 'Reject':
        await db
          .update(messages)
          .set({ status: 'rejected', error: event.reject?.reason ?? 'Rejeitada pelo provedor.', failedAt: now })
          .where(eq(messages.id, message.id));
        await addMessageEvent(db, message, 'reject', { reason: event.reject?.reason ?? null }, now);
        return true;
      case 'DeliveryDelay':
        await addMessageEvent(db, message, 'delivery_delay', { type: event.deliveryDelay?.delayType ?? null }, now);
        return true;
      case 'Rendering Failure':
        await db
          .update(messages)
          .set({ status: 'failed', error: event.failure?.errorMessage ?? 'Falha de renderização.', failedAt: now })
          .where(eq(messages.id, message.id));
        await addMessageEvent(db, message, 'rendering_failure', { error: event.failure?.errorMessage ?? null }, now);
        return true;
      default:
        return false;
    }
  }

  /** Hard bounce e reclamação: supressão global e inscrições marcadas (só o próprio contato reverte). */
  async #suppress(message: MessageRow, reason: 'bounced' | 'complained', recipients: readonly string[]): Promise<void> {
    const { db } = this.#deps;
    const emails = new Set([message.toEmail.toLowerCase(), ...recipients.map((r) => r.trim().toLowerCase())]);
    // Só o destinatário principal (cc/bcc não são contatos do workspace nesta fase).
    const target = message.toEmail.toLowerCase();
    if (!emails.has(target)) return;
    await this.#deps.suppressions.record(db, message.workspaceId, target, null, reason);
    if (!message.contactId) return;
    await db
      .update(subscriptions)
      .set({ status: reason, updatedAt: this.#deps.clock.now() })
      .where(and(eq(subscriptions.contactId, message.contactId), inArray(subscriptions.status, ['active', 'pending'])));
    await addContactEvent(
      db,
      message.workspaceId,
      message.contactId,
      reason === 'bounced' ? 'contact.bounced' : 'contact.complained',
      {
        message_id: message.id,
      },
    );
  }
}
