/**
 * Webhooks de saída (seção 5.12): endpoints cadastrados pelo cliente, entrega assinada (HMAC-SHA256),
 * retentativa com backoff, histórico, teste e desativação automática.
 *
 * Regras que importam:
 * - a fila de saída é gravada na transação do evento (`outbox.ts`); um worker **reivindica** as
 *   entregas vencidas com `FOR UPDATE SKIP LOCKED` e uma trava com prazo: dois workers nunca entregam
 *   a mesma; uma entrega presa (worker caiu) volta para a fila quando a trava vence;
 * - a URL passa pela proteção SSRF no cadastro e de novo na conexão (DNS conferido na hora);
 * - 410 desativa o endpoint na hora; falhas seguidas (10+) por 24 h ou mais também, com o motivo;
 * - o segredo só aparece na criação e na rotação.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, count, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { lists, segments, webhookDeliveries, webhookEndpoints } from '../db/schema.ts';
import type { SiloKeys } from '../security/keys.ts';
import { checkOutboundUrl, OutboundError, type OutboundPolicy, requestOutbound } from '../security/outbound.ts';
import type { UsageService } from '../usage/service.ts';
import { envelope, TEST_EVENT_TYPE, WEBHOOK_EVENT_TYPES } from './outbox.ts';

/** Espera depois de cada tentativa que falhou (a 7ª falha encerra a entrega). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** Desativação automática: tantas falhas seguidas e falhando há tanto tempo. */
export const DISABLE_AFTER_FAILURES = 10;
export const DISABLE_AFTER_MS = 24 * 3_600_000;
const LOCK_MS = 2 * 60_000;
const TIMEOUT_MS = 10_000;
const RESPONSE_BYTES = 1024;

const eventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);

export const webhookEndpointInputSchema = z
  .object({
    url: z.string().trim().min(1).max(2000),
    description: z.string().trim().max(200).nullable().optional(),
    events: z
      .array(eventTypeSchema)
      .min(1)
      .max(WEBHOOK_EVENT_TYPES.length)
      .transform((list) => [...new Set(list)].sort()),
    list_id: z.uuid().nullable().optional(),
    segment_id: z.uuid().nullable().optional(),
  })
  .refine((v) => !(v.list_id && v.segment_id), { error: 'Filtre por lista ou por segmento, não pelos dois.' });

export const webhookEndpointUpdateSchema = z.object({
  url: z.string().trim().min(1).max(2000).optional(),
  description: z.string().trim().max(200).nullable().optional(),
  events: z
    .array(eventTypeSchema)
    .min(1)
    .max(WEBHOOK_EVENT_TYPES.length)
    .transform((list) => [...new Set(list)].sort())
    .optional(),
  list_id: z.uuid().nullable().optional(),
  segment_id: z.uuid().nullable().optional(),
  /** Reativar (zera o contador de falhas) ou desativar manualmente. */
  status: z.enum(['active', 'disabled']).optional(),
});

export const deliveryQuerySchema = z.object({
  status: z.enum(['pending', 'sending', 'succeeded', 'failed', 'canceled']).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

type EndpointRow = typeof webhookEndpoints.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

export function serializeEndpoint(row: EndpointRow) {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    events: row.events,
    list_id: row.listId,
    segment_id: row.segmentId,
    status: row.status,
    disabled_reason: row.disabledReason,
    disabled_at: row.disabledAt?.toISOString() ?? null,
    consecutive_failures: row.consecutiveFailures,
    last_success_at: row.lastSuccessAt?.toISOString() ?? null,
    last_failure_at: row.lastFailureAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function serializeDelivery(row: DeliveryRow) {
  return {
    id: row.id,
    endpoint_id: row.endpointId,
    event_id: row.eventId,
    event_type: row.eventType,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.status === 'pending' ? row.nextAttemptAt.toISOString() : null,
    last_attempt_at: row.lastAttemptAt?.toISOString() ?? null,
    response_status: row.responseStatus,
    response_body: row.responseBody,
    error: row.error,
    duration_ms: row.durationMs,
    payload: row.payload,
    created_at: row.createdAt.toISOString(),
    completed_at: row.completedAt?.toISOString() ?? null,
  };
}

/** Cabeçalho `X-Argos-Signature`: `v1=` + HMAC-SHA256 hex de `<timestamp>.<corpo>` com o segredo. */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function newSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

export interface WebhooksDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  usage: UsageService;
  outbound: OutboundPolicy;
}

type AttemptOutcome = { durationMs: number } & (
  | { kind: 'success'; status: number; body: string }
  | { kind: 'gone'; status: number; body: string }
  | { kind: 'failure'; status: number | null; body: string | null; error: string; retryable: boolean }
);

export class WebhooksService {
  readonly #deps: WebhooksDeps;

  constructor(deps: WebhooksDeps) {
    this.#deps = deps;
  }

  #checkUrl(raw: string): string {
    try {
      return checkOutboundUrl(raw, this.#deps.outbound).toString();
    } catch (error) {
      const message = error instanceof OutboundError ? error.message : 'URL inválida.';
      throw problems.unprocessable(`URL do webhook recusada: ${message}`, [{ path: 'url', message }]);
    }
  }

  async #checkFilter(workspaceId: string, listId: string | null, segmentId: string | null): Promise<void> {
    if (listId) {
      const row = await this.#deps.db.query.lists.findFirst({
        where: and(eq(lists.id, listId), eq(lists.workspaceId, workspaceId)),
      });
      if (!row) throw problems.unprocessable('Lista do filtro não encontrada.');
    }
    if (segmentId) {
      const row = await this.#deps.db.query.segments.findFirst({
        where: and(eq(segments.id, segmentId), eq(segments.workspaceId, workspaceId)),
      });
      if (!row) throw problems.unprocessable('Segmento do filtro não encontrado.');
    }
  }

  async #find(workspaceId: string, id: string): Promise<EndpointRow> {
    const row = await this.#deps.db.query.webhookEndpoints.findFirst({
      where: and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.workspaceId, workspaceId)),
    });
    if (!row) throw problems.notFound('Endpoint de webhook não encontrado.');
    return row;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'webhooks.read');
    const rows = await this.#deps.db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.workspaceId, workspaceId))
      .orderBy(webhookEndpoints.createdAt);
    return { data: rows.map(serializeEndpoint), event_types: WEBHOOK_EVENT_TYPES };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'webhooks.read');
    return serializeEndpoint(await this.#find(workspaceId, id));
  }

  async create(actor: Actor, input: z.infer<typeof webhookEndpointInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', { action: 'webhooks.create' });
    const url = this.#checkUrl(input.url);
    await this.#checkFilter(workspaceId, input.list_id ?? null, input.segment_id ?? null);
    const settings = await this.#deps.usage.settings();
    const limit = settings?.limits.webhook_endpoints ?? null;
    const secret = newSecret();
    const now = this.#deps.clock.now();
    const row = await this.#deps.db.transaction(async (tx) => {
      if (limit !== null) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7120309)`);
        const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(webhookEndpoints);
        if (n >= limit) {
          throw problems.planLimit(
            'webhook_endpoints',
            `O plano permite até ${String(limit)} endpoint(s) de webhook. Troque de plano para cadastrar mais.`,
            limit,
          );
        }
      }
      const [created] = await tx
        .insert(webhookEndpoints)
        .values({
          id: uuidv7(),
          workspaceId,
          url,
          description: input.description ?? null,
          events: input.events,
          listId: input.list_id ?? null,
          segmentId: input.segment_id ?? null,
          secretEnc: this.#deps.keys.secretBox.encrypt(secret),
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!created) throw new Error('falha ao gravar o endpoint');
      await recordAudit(tx, actor, {
        action: 'webhooks.create',
        targetType: 'webhook_endpoint',
        targetId: created.id,
        details: { url: created.url, events: created.events },
      });
      return created;
    });
    return { ...serializeEndpoint(row), secret };
  }

  async update(actor: Actor, id: string, input: z.infer<typeof webhookEndpointUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', {
      action: 'webhooks.update',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
    const current = await this.#find(workspaceId, id);
    const listId = input.list_id === undefined ? current.listId : input.list_id;
    const segmentId = input.segment_id === undefined ? current.segmentId : input.segment_id;
    if (listId && segmentId) throw problems.unprocessable('Filtre por lista ou por segmento, não pelos dois.');
    await this.#checkFilter(workspaceId, input.list_id ?? null, input.segment_id ?? null);
    const now = this.#deps.clock.now();
    const statusChange =
      input.status === 'active' && current.status !== 'active'
        ? {
            status: 'active' as const,
            disabledReason: null,
            disabledAt: null,
            consecutiveFailures: 0,
            failingSince: null,
          }
        : input.status === 'disabled' && current.status !== 'disabled'
          ? { status: 'disabled' as const, disabledReason: 'manual', disabledAt: now }
          : {};
    const [row] = await this.#deps.db
      .update(webhookEndpoints)
      .set({
        ...(input.url !== undefined ? { url: this.#checkUrl(input.url) } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.events ? { events: input.events } : {}),
        listId,
        segmentId,
        ...statusChange,
        updatedAt: now,
      })
      .where(eq(webhookEndpoints.id, id))
      .returning();
    if (!row) throw problems.notFound('Endpoint de webhook não encontrado.');
    if (statusChange.status === 'disabled') await this.#cancelPending(id, now);
    await recordAudit(this.#deps.db, actor, {
      action: 'webhooks.update',
      targetType: 'webhook_endpoint',
      targetId: id,
      details: { fields: Object.keys(input) },
    });
    return serializeEndpoint(row);
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', {
      action: 'webhooks.delete',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    await this.#deps.db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'webhooks.delete',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
  }

  /** Novo segredo (o antigo deixa de valer na hora). Só aqui e na criação o segredo aparece. */
  async rotateSecret(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', {
      action: 'webhooks.rotate_secret',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    const secret = newSecret();
    await this.#deps.db
      .update(webhookEndpoints)
      .set({ secretEnc: this.#deps.keys.secretBox.encrypt(secret), updatedAt: this.#deps.clock.now() })
      .where(eq(webhookEndpoints.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'webhooks.rotate_secret',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
    return { secret };
  }

  /** Botão "testar": entrega agora um evento `webhook.test` e devolve o resultado (não mexe na saúde do endpoint). */
  async test(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', {
      action: 'webhooks.test',
      targetType: 'webhook_endpoint',
      targetId: id,
    });
    const endpoint = await this.#find(workspaceId, id);
    const now = this.#deps.clock.now();
    const eventId = uuidv7();
    const [delivery] = await this.#deps.db
      .insert(webhookDeliveries)
      .values({
        id: uuidv7(),
        workspaceId,
        endpointId: id,
        eventId,
        eventType: TEST_EVENT_TYPE,
        payload: envelope(eventId, TEST_EVENT_TYPE, workspaceId, now, {
          message: 'Teste do Argos Mail: se você recebeu isto, o endpoint está funcionando.',
        }),
        status: 'sending',
        attempts: 1,
        nextAttemptAt: now,
        lockedUntil: new Date(now.getTime() + LOCK_MS),
        lastAttemptAt: now,
        createdAt: now,
      })
      .returning();
    if (!delivery) throw new Error('falha ao gravar a entrega de teste');
    const outcome = await this.#send(endpoint, delivery);
    const [done] = await this.#deps.db
      .update(webhookDeliveries)
      .set({
        status: outcome.kind === 'success' ? 'succeeded' : 'failed',
        lockedUntil: null,
        responseStatus: outcome.status,
        responseBody: outcome.body,
        error:
          outcome.kind === 'failure' ? outcome.error : outcome.kind === 'gone' ? 'O endpoint respondeu 410.' : null,
        durationMs: outcome.durationMs,
        completedAt: this.#deps.clock.now(),
      })
      .where(eq(webhookDeliveries.id, delivery.id))
      .returning();
    return serializeDelivery(done ?? delivery);
  }

  async deliveries(actor: Actor, id: string, query: z.infer<typeof deliveryQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'webhooks.read');
    await this.#find(workspaceId, id);
    const rows = await this.#deps.db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.endpointId, id),
          query.status ? eq(webhookDeliveries.status, query.status) : undefined,
          query.cursor ? lt(webhookDeliveries.id, query.cursor) : undefined,
        ),
      )
      .orderBy(desc(webhookDeliveries.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(serializeDelivery),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** Reenviar uma entrega (falhou, foi cancelada ou o cliente quer de novo): volta para a fila agora. */
  async redeliver(actor: Actor, endpointId: string, deliveryId: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'webhooks.write', {
      action: 'webhooks.redeliver',
      targetType: 'webhook_delivery',
      targetId: deliveryId,
    });
    const endpoint = await this.#find(workspaceId, endpointId);
    if (endpoint.status !== 'active') throw problems.conflict('Reative o endpoint antes de reenviar.');
    const [row] = await this.#deps.db
      .update(webhookDeliveries)
      .set({ status: 'pending', nextAttemptAt: this.#deps.clock.now(), lockedUntil: null, completedAt: null })
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.endpointId, endpointId),
          inArray(webhookDeliveries.status, ['succeeded', 'failed', 'canceled']),
        ),
      )
      .returning();
    if (!row) throw problems.conflict('A entrega não existe ou ainda está na fila.');
    return serializeDelivery(row);
  }

  async #cancelPending(endpointId: string, now: Date): Promise<void> {
    await this.#deps.db
      .update(webhookDeliveries)
      .set({ status: 'canceled', lockedUntil: null, completedAt: now })
      .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, 'pending')));
  }

  // --- Worker ---------------------------------------------------------------------------------

  /**
   * Entrega as vencidas: reivindica um lote (SKIP LOCKED + trava com prazo), entrega e grava. Volta
   * quantas tentou. Seguro com vários workers em paralelo.
   */
  async deliverDue(options: { batch?: number; budgetMs?: number } = {}): Promise<number> {
    const limit = options.batch ?? 25;
    const started = Date.now();
    let total = 0;
    for (;;) {
      const claimed = await this.#claim(limit);
      if (claimed.length === 0) break;
      await Promise.all(claimed.map((delivery) => this.#deliver(delivery)));
      total += claimed.length;
      if (claimed.length < limit || Date.now() - started > (options.budgetMs ?? 50_000)) break;
    }
    return total;
  }

  async #claim(limit: number): Promise<DeliveryRow[]> {
    const now = this.#deps.clock.now();
    const at = now.toISOString();
    const result = await this.#deps.db.execute<{ id: string }>(sql`
      WITH picked AS MATERIALIZED (
        SELECT id FROM webhook_deliveries
        WHERE (status = 'pending' AND next_attempt_at <= ${at}::timestamptz)
           OR (status = 'sending' AND locked_until < ${at}::timestamptz)
        ORDER BY next_attempt_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      UPDATE webhook_deliveries d
      SET status = 'sending', attempts = d.attempts + 1, last_attempt_at = ${at}::timestamptz,
          locked_until = ${new Date(now.getTime() + LOCK_MS).toISOString()}::timestamptz
      FROM picked WHERE d.id = picked.id
      RETURNING d.id`);
    const ids = result.rows.map((r) => r.id);
    if (ids.length === 0) return [];
    return this.#deps.db.select().from(webhookDeliveries).where(inArray(webhookDeliveries.id, ids));
  }

  async #send(endpoint: EndpointRow, delivery: DeliveryRow): Promise<AttemptOutcome> {
    const body = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(this.#deps.clock.now().getTime() / 1000).toString();
    const secret = this.#deps.keys.secretBox.decrypt(endpoint.secretEnc);
    const headers = {
      'content-type': 'application/json',
      'user-agent': 'ArgosMail-Webhooks/1',
      'x-argos-event': delivery.eventType,
      'x-argos-event-id': delivery.eventId,
      'x-argos-delivery': delivery.id,
      'x-argos-timestamp': timestamp,
      'x-argos-signature': signWebhook(secret, timestamp, body),
    };
    const startedAt = Date.now();
    try {
      const response = await requestOutbound('POST', endpoint.url, body, headers, {
        policy: this.#deps.outbound,
        timeoutMs: TIMEOUT_MS,
        maxBytes: RESPONSE_BYTES,
      });
      const durationMs = Date.now() - startedAt;
      if (response.status >= 200 && response.status < 300) {
        return { kind: 'success', status: response.status, body: response.body, durationMs };
      }
      if (response.status === 410) return { kind: 'gone', status: 410, body: response.body, durationMs };
      return {
        durationMs,
        kind: 'failure',
        status: response.status,
        body: response.body,
        error: `O endpoint respondeu ${String(response.status)}.`,
        retryable: true,
      };
    } catch (error) {
      const failure = error instanceof OutboundError ? error : new OutboundError(String(error), true);
      return {
        kind: 'failure',
        status: null,
        body: null,
        error: failure.message,
        retryable: failure.retryable,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async #deliver(delivery: DeliveryRow): Promise<void> {
    const { db, clock } = this.#deps;
    const endpoint = await db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, delivery.endpointId) });
    if (endpoint?.status !== 'active') {
      await db
        .update(webhookDeliveries)
        .set({ status: 'canceled', lockedUntil: null, completedAt: clock.now() })
        .where(eq(webhookDeliveries.id, delivery.id));
      return;
    }
    const outcome = await this.#send(endpoint, delivery);
    const durationMs = outcome.durationMs;
    const now = clock.now();
    const finalFailure =
      outcome.kind === 'gone' ||
      (outcome.kind === 'failure' && (!outcome.retryable || delivery.attempts >= MAX_ATTEMPTS));
    await db
      .update(webhookDeliveries)
      .set({
        status: outcome.kind === 'success' ? 'succeeded' : finalFailure ? 'failed' : 'pending',
        lockedUntil: null,
        responseStatus: outcome.status,
        responseBody: outcome.body,
        error:
          outcome.kind === 'success' ? null : outcome.kind === 'gone' ? 'O endpoint respondeu 410.' : outcome.error,
        durationMs,
        ...(outcome.kind === 'success' || finalFailure
          ? { completedAt: now }
          : {
              nextAttemptAt: new Date(
                now.getTime() + (RETRY_DELAYS_MS[delivery.attempts - 1] ?? RETRY_DELAYS_MS.at(-1) ?? 60_000),
              ),
            }),
      })
      .where(and(eq(webhookDeliveries.id, delivery.id), eq(webhookDeliveries.status, 'sending')));

    if (outcome.kind === 'success') {
      await db
        .update(webhookEndpoints)
        .set({ consecutiveFailures: 0, failingSince: null, lastSuccessAt: now })
        .where(eq(webhookEndpoints.id, endpoint.id));
      return;
    }
    if (outcome.kind === 'gone') {
      await this.#disable(endpoint.id, 'gone', now);
      return;
    }
    const [health] = await db
      .update(webhookEndpoints)
      .set({
        consecutiveFailures: sql`${webhookEndpoints.consecutiveFailures} + 1`,
        failingSince: sql`coalesce(${webhookEndpoints.failingSince}, ${now.toISOString()}::timestamptz)`,
        lastFailureAt: now,
      })
      .where(eq(webhookEndpoints.id, endpoint.id))
      .returning({ failures: webhookEndpoints.consecutiveFailures, since: webhookEndpoints.failingSince });
    if (
      health?.since &&
      health.failures >= DISABLE_AFTER_FAILURES &&
      now.getTime() - health.since.getTime() >= DISABLE_AFTER_MS
    ) {
      await this.#disable(endpoint.id, 'failures', now);
    }
  }

  async #disable(endpointId: string, reason: 'gone' | 'failures', now: Date): Promise<void> {
    await this.#deps.db
      .update(webhookEndpoints)
      .set({ status: 'disabled', disabledReason: reason, disabledAt: now, updatedAt: now })
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.status, 'active')));
    await this.#cancelPending(endpointId, now);
  }

  /** Retenção do histórico de entregas concluídas (job diário). */
  async purge(before: Date): Promise<number> {
    const removed = await this.#deps.db
      .delete(webhookDeliveries)
      .where(
        and(
          inArray(webhookDeliveries.status, ['succeeded', 'failed', 'canceled']),
          lte(webhookDeliveries.createdAt, before),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    return removed.length;
  }
}
