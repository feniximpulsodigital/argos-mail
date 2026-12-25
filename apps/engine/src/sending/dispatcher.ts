/**
 * Consumidor das filas de envio: confere tudo de novo no momento do envio (conta suspensa, domínio
 * do remetente verificado, supressão, aquecimento), respeita o ritmo e o circuit breaker, e só marca
 * "enviado" o que o provedor aceitou.
 */
import { SendError, type EmailAttachment, type SendingAdapter } from '@argos/email';
import { startOfCalendarDay, type Clock } from '@argos/shared/dates';
import { and, eq, gte, like, sql } from 'drizzle-orm';
import { addContactEvent } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database } from '../db/client.ts';
import { messagePayloads, messages, sendingDomains, siloSettings, type StoredAttachment } from '../db/schema.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { addMessageEvent, queueFor, type MessageRow } from '../messages/service.ts';
import type { SiloKeys } from '../security/keys.ts';
import type { UsageService } from '../usage/service.ts';
import { domainOf } from './senders.ts';
import { warmupDailyCap, type CircuitBreaker, type PriorityRateLimiter } from './throttle.ts';

export const MAX_SEND_ATTEMPTS = 6;

/** Quantos emails de marketing deste domínio já saíram hoje (aquecimento). */
export async function marketingSentToday(db: Database, clock: Clock, domain: string): Promise<number> {
  const start = startOfCalendarDay(clock.now());
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.stream, 'marketing'), like(messages.fromEmail, `%@${domain}`), gte(messages.sentAt, start)));
  return row?.n ?? 0;
}

export interface SendingRuntime {
  /** Nulo = nenhum provedor configurado (a API responde 400 antes de enfileirar). */
  adapter: SendingAdapter | null;
  tenantId: string;
}

export interface DispatcherDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  suppressions: Suppressions;
  usage: UsageService;
  queue: JobQueue;
  runtime: SendingRuntime;
  limiter: PriorityRateLimiter;
  breaker: CircuitBreaker;
}

export type DispatchOutcome = 'sent' | 'skipped' | 'deferred' | 'suppressed' | 'failed';

/** Falha que vale tentar de novo (a fila reprocessa com backoff). */
export class RetryableSendFailure extends Error {
  override readonly name = 'RetryableSendFailure';
}

export class Dispatcher {
  readonly #deps: DispatcherDeps;
  #rateCheckedAt = 0;

  constructor(deps: DispatcherDeps) {
    this.#deps = deps;
  }

  /** A taxa por cliente vem do master (limites do plano); relida a cada 30 s. */
  async refreshRate(): Promise<void> {
    const now = Date.now();
    if (now - this.#rateCheckedAt < 30_000) return;
    this.#rateCheckedAt = now;
    const settings = await this.#deps.usage.settings();
    if (settings && settings.sending_rate_per_second !== this.#deps.limiter.rate) {
      this.#deps.limiter.setRate(settings.sending_rate_per_second);
    }
  }

  async #fail(message: MessageRow, reason: string): Promise<DispatchOutcome> {
    const now = this.#deps.clock.now();
    await this.#deps.db
      .update(messages)
      .set({ status: 'failed', error: reason, failedAt: now })
      .where(eq(messages.id, message.id));
    await this.#deps.db
      .update(messagePayloads)
      .set({ attachmentsEnc: null })
      .where(eq(messagePayloads.messageId, message.id));
    await addMessageEvent(this.#deps.db, message, 'failed', { reason }, now);
    return 'failed';
  }

  async #defer(message: MessageRow, seconds: number): Promise<DispatchOutcome> {
    await this.#deps.queue.send(queueFor(message.stream), { message_id: message.id }, { startAfterSeconds: seconds });
    return 'deferred';
  }

  #marketingSentToday(domain: string): Promise<number> {
    return marketingSentToday(this.#deps.db, this.#deps.clock, domain);
  }

  async dispatch(messageId: string): Promise<DispatchOutcome> {
    const { db, clock } = this.#deps;
    const message = await db.query.messages.findFirst({ where: eq(messages.id, messageId) });
    if (message?.status !== 'queued') return 'skipped';

    const silo = await db.query.siloSettings.findFirst({
      columns: { suspension: true },
      where: eq(siloSettings.id, 1),
    });
    // Conta suspensa: nada sai; tenta de novo mais tarde (se pagar, segue a fila).
    if (silo?.suspension) return this.#defer(message, 15 * 60);

    const domainName = domainOf(message.fromEmail);
    const domain = await db.query.sendingDomains.findFirst({ where: eq(sendingDomains.domain, domainName) });
    if (domain?.status !== 'verified') {
      return this.#fail(message, `O domínio ${domainName} do remetente não está verificado nesta conta.`);
    }

    const suppression = await this.#deps.suppressions.stateFor(db, message.workspaceId, message.toEmail);
    if (suppression.global) {
      await db
        .update(messages)
        .set({ status: 'suppressed', error: `Destinatário suprimido (${suppression.global}).` })
        .where(eq(messages.id, message.id));
      await db.update(messagePayloads).set({ attachmentsEnc: null }).where(eq(messagePayloads.messageId, message.id));
      return 'suppressed';
    }

    if (message.stream === 'marketing') {
      const cap = warmupDailyCap(domain.verifiedAt, clock.now());
      if (cap !== null && (await this.#marketingSentToday(domainName)) >= cap) {
        const tomorrow = startOfCalendarDay(new Date(clock.now().getTime() + 86_400_000));
        return this.#defer(message, Math.max(60, Math.ceil((tomorrow.getTime() - clock.now().getTime()) / 1000)));
      }
    }

    const adapter = this.#deps.runtime.adapter;
    if (!adapter) return this.#fail(message, 'Nenhum provedor de envio configurado.');
    if (!this.#deps.breaker.allow()) {
      throw new RetryableSendFailure('Envio pausado por falhas seguidas do provedor (circuit breaker).');
    }
    await this.refreshRate();
    await this.#deps.limiter.acquire(message.stream === 'marketing' ? 'marketing' : 'transactional');

    return db.transaction(async (tx) => {
      // Trava a mensagem: outra cópia do job (retentativa) não envia em paralelo.
      const [locked] = await tx
        .select()
        .from(messages)
        .where(eq(messages.id, messageId))
        .for('update', { skipLocked: true });
      if (locked?.status !== 'queued') return 'skipped' as const;
      const payload = await tx.query.messagePayloads.findFirst({ where: eq(messagePayloads.messageId, messageId) });
      if (!payload) return this.#fail(locked, 'Conteúdo da mensagem ausente.');
      const stored: StoredAttachment[] = payload.attachmentsEnc
        ? (JSON.parse(this.#deps.keys.secretBox.decrypt(payload.attachmentsEnc)) as StoredAttachment[])
        : [];
      const attachments: EmailAttachment[] = stored.map((attachment) => ({
        filename: attachment.filename,
        contentType: attachment.content_type,
        content: Buffer.from(attachment.content, 'base64'),
        disposition: attachment.disposition,
        ...(attachment.content_id ? { contentId: attachment.content_id } : {}),
      }));
      const now = clock.now();
      try {
        const result = await adapter.send(
          {
            from: { email: locked.fromEmail, ...(locked.fromName ? { name: locked.fromName } : {}) },
            to: [{ email: locked.toEmail }],
            cc: payload.cc.map((email) => ({ email })),
            bcc: payload.bcc.map((email) => ({ email })),
            ...(locked.replyTo ? { replyTo: [{ email: locked.replyTo }] } : {}),
            subject: locked.subject,
            html: payload.html,
            text: payload.text,
            headers: payload.headers,
            attachments,
            tags: { message_id: locked.id, workspace_id: locked.workspaceId },
          },
          { tenantId: this.#deps.runtime.tenantId, stream: locked.stream },
        );
        this.#deps.breaker.success();
        await tx
          .update(messages)
          .set({
            status: 'sent',
            providerMessageId: result.providerMessageId,
            sentAt: now,
            attempts: locked.attempts + 1,
            error: null,
          })
          .where(eq(messages.id, messageId));
        await tx.update(messagePayloads).set({ attachmentsEnc: null }).where(eq(messagePayloads.messageId, messageId));
        await addMessageEvent(tx, locked, 'sent', { provider_message_id: result.providerMessageId }, now);
        if (locked.contactId) {
          await addContactEvent(tx, locked.workspaceId, locked.contactId, 'message.sent', {
            message_id: locked.id,
            subject: locked.subject,
            stream: locked.stream,
          });
        }
        await this.#deps.usage.recordSending({ sent: 1 });
        return 'sent' as const;
      } catch (error) {
        const retryable = error instanceof SendError ? error.retryable : true;
        const reason = error instanceof Error ? error.message : String(error);
        if (!retryable) return this.#fail(locked, reason);
        this.#deps.breaker.failure();
        const attempts = locked.attempts + 1;
        if (attempts >= MAX_SEND_ATTEMPTS)
          return this.#fail(locked, `Provedor indisponível depois de ${String(attempts)} tentativas: ${reason}`);
        await tx.update(messages).set({ attempts, error: reason }).where(eq(messages.id, messageId));
        throw new RetryableSendFailure(reason);
      }
    });
  }
}
