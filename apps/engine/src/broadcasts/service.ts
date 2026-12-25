/**
 * Campanhas (seção 5.8). A audiência é congelada no início do envio em `broadcast_recipients`, que
 * é a fila durável: cada destinatário sai uma vez, e pausar/retomar/cancelar só mexe no que ainda
 * está `pending`. O envio anda em lotes (um job por lote); "enviado" é o que o provedor aceitou.
 *
 * Teste A/B: a amostra (fase 0) é dividida entre as variações; depois da espera, a vencedora
 * (por abertura, clique ou escolha manual) vai para o restante (fase 1).
 */
import { emitMessagesSent } from '../webhooks/outbox.ts';
import { prepareTemplate, SendError, TemplateError, type PreparedTemplate } from '@argos/email';
import { isValidTimeZone, startOfCalendarDay, zonedTimeToInstant, type Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { HttpProblem, problems } from '@argos/server-kit';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import {
  broadcastRecipients,
  broadcasts,
  broadcastVariants,
  contacts,
  lists,
  messageEvents,
  messages,
  segments,
  siloSettings,
  subscriptions,
  workspaces,
  type BroadcastReportSnapshot,
  type BroadcastStatus,
  type RecipientStatus,
} from '../db/schema.ts';
import { QUEUES, type JobQueue } from '../jobs/queue.ts';
import type { PublicSubscriptionService } from '../lists/public.ts';
import type { SegmentsService } from '../segments/service.ts';
import type { SiloKeys } from '../security/keys.ts';
import { marketingSentToday, MAX_SEND_ATTEMPTS, type SendingRuntime } from '../sending/dispatcher.ts';
import type { SendersService } from '../sending/senders.ts';
import { warmupDailyCap, type CircuitBreaker, type PriorityRateLimiter } from '../sending/throttle.ts';
import { applyTracking, shouldTrack } from '../sending/tracking.ts';
import { templateProblem, type TemplatesService } from '../templates/service.ts';
import { templateVariables } from '../transactional/service.ts';
import type { UsageService } from '../usage/service.ts';
import { addUtm, ensureUnsubscribeFooter, unsubscribeHeaders } from './content.ts';

/** Falhas ficam disponíveis para reenvio por 7 dias (seção 5.8). */
export const FAILED_RETENTION_DAYS = 7;
const FLUSH_EVERY = 100;
const STALE_CLAIM_MS = 10 * 60_000;
const RETRY_BASE_SECONDS = 30;
const LABELS = ['A', 'B', 'C', 'D'] as const;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

// ---------------------------------------------------------------------------------------------
// Entrada

const utmText = z.string().trim().max(200);
export const utmSchema = z
  .object({
    source: utmText.optional(),
    medium: utmText.optional(),
    campaign: utmText.optional(),
    content: utmText.optional(),
    term: utmText.optional(),
  })
  .strict();

const variantSchema = z.object({
  template_id: z.uuid(),
  /** Assunto próprio da variação; vazio = o do template. */
  subject: z.string().trim().min(1).max(300).nullable().optional(),
});

const abTestSchema = z.object({
  sample_percent: z.number().int().min(2).max(50),
  wait_hours: z.number().int().min(1).max(168),
  metric: z.enum(['open', 'click', 'manual']),
});

const broadcastShape = {
  name: z.string().trim().min(1).max(200),
  list_ids: z.array(z.uuid()).min(1).max(20),
  /** Filtro opcional: só quem também está no segmento (calculado na hora do envio). */
  segment_id: z.uuid().nullable().optional(),
  sender_id: z.uuid(),
  variants: z.array(variantSchema).min(1).max(4),
  ab_test: abTestSchema.nullable().optional(),
  utm: utmSchema.optional(),
  track_opens: z.boolean().optional(),
  track_clicks: z.boolean().optional(),
};

export const broadcastInputSchema = z.object(broadcastShape);
export const broadcastUpdateSchema = z.object(broadcastShape).partial();

export const broadcastStateSchema = z.discriminatedUnion('status', [
  /** Enviar agora, retomar a pausada ou tentar de novo a que falhou. */
  z.object({ status: z.literal('sending') }),
  z.object({
    status: z.literal('scheduled'),
    /** Instante com fuso (ISO 8601) ou hora de parede + fuso. */
    scheduled_at: z.iso.datetime({ offset: true }).optional(),
    scheduled_local: z.string().regex(LOCAL_DATE_TIME).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({ status: z.literal('paused') }),
  z.object({ status: z.literal('canceled') }),
  /** Tira do agendamento (volta a rascunho). */
  z.object({ status: z.literal('draft') }),
]);

export const broadcastQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(['draft', 'scheduled', 'sending', 'paused', 'completed', 'canceled', 'failed']).optional(),
});

export const RECIPIENT_STAGES = [
  'sent',
  'delivered',
  'opened',
  'clicked',
  'bounced',
  'complained',
  'unsubscribed',
  'failed',
  'pending',
  'skipped',
] as const;
export const recipientQuerySchema = z.object({
  stage: z.enum(RECIPIENT_STAGES).default('sent'),
  cursor: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const audienceEstimateSchema = z.object({
  list_ids: z.array(z.uuid()).min(1).max(20),
  segment_id: z.uuid().nullable().optional(),
});
export const winnerSchema = z.object({ variant_id: z.uuid() });

type BroadcastRow = typeof broadcasts.$inferSelect;
type VariantRow = typeof broadcastVariants.$inferSelect;
type BroadcastInput = z.infer<typeof broadcastInputSchema>;

export function serializeBroadcast(row: BroadcastRow, variants: readonly VariantRow[]) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    list_ids: row.listIds,
    segment_id: row.segmentId,
    sender_id: row.senderId,
    utm: row.utm,
    track_opens: row.trackOpens,
    track_clicks: row.trackClicks,
    variants: [...variants]
      .sort((a, b) => a.position - b.position)
      .map((v) => ({
        id: v.id,
        label: v.label,
        template_id: v.templateId,
        template_version: v.templateVersion,
        subject: v.subject,
      })),
    ab_test: row.abTest,
    ab_state: row.abState,
    winner_variant_id: row.winnerVariantId,
    test_ends_at: row.testEndsAt?.toISOString() ?? null,
    scheduled_at: row.scheduledAt?.toISOString() ?? null,
    timezone: row.timezone,
    recipients_count: row.recipientsCount,
    started_at: row.startedAt?.toISOString() ?? null,
    paused_at: row.pausedAt?.toISOString() ?? null,
    completed_at: row.completedAt?.toISOString() ?? null,
    canceled_at: row.canceledAt?.toISOString() ?? null,
    failure_reason: row.failureReason,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** Transições permitidas (o resto é 409). */
const TRANSITIONS: Record<BroadcastStatus, readonly BroadcastStatus[]> = {
  draft: ['scheduled', 'sending'],
  scheduled: ['draft', 'scheduled', 'sending', 'canceled'],
  sending: ['paused', 'canceled'],
  paused: ['sending', 'canceled'],
  failed: ['sending', 'canceled'],
  completed: [],
  canceled: [],
};

const EDITABLE: readonly BroadcastStatus[] = ['draft', 'scheduled'];

export type ChunkOutcome = 'more' | 'waiting' | 'done' | 'stopped';

export interface BroadcastsDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  suppressions: Suppressions;
  usage: UsageService;
  templates: TemplatesService;
  senders: SendersService;
  publicLists: PublicSubscriptionService;
  queue: JobQueue;
  runtime: SendingRuntime;
  limiter: PriorityRateLimiter;
  breaker: CircuitBreaker;
  refreshRate: () => Promise<void>;
  publicUrl: string;
  segments: SegmentsService;
}

interface Claimed {
  contactId: string;
  email: string;
  variantId: string | null;
  attempts: number;
}

interface Outcome {
  contact_id: string;
  status: RecipientStatus;
  message_id: string | null;
  error: string | null;
  attempts: number;
  next_attempt_at: string | null;
  failed_at: string | null;
}

/** Mensagem aceita pelo provedor, como vai para o banco (snake_case: é lida pelo `jsonb_to_recordset`). */
interface SentRecord {
  id: string;
  contact_id: string;
  variant_id: string;
  template_id: string;
  template_version: number | null;
  to_email: string;
  subject: string;
  provider_message_id: string;
  attempts: number;
  track_opens: boolean;
  track_clicks: boolean;
  /** O HTML da campanha não é guardado por destinatário (é o mesmo template); só os links do clique. */
  links: string[];
  event_id: string;
  contact_event_id: string;
}

interface FromIdentity {
  email: string;
  name: string | null;
  replyTo: string | null;
}

interface PreparedVariant {
  row: VariantRow;
  prepared: PreparedTemplate;
}

export class BroadcastsService {
  readonly #deps: BroadcastsDeps;

  constructor(deps: BroadcastsDeps) {
    this.#deps = deps;
  }

  // --- Leitura ---------------------------------------------------------------------------------

  async #find(workspaceId: string, id: string): Promise<BroadcastRow> {
    const row = await this.#deps.db.query.broadcasts.findFirst({
      where: and(eq(broadcasts.id, id), eq(broadcasts.workspaceId, workspaceId)),
    });
    if (!row) throw problems.notFound('Campanha não encontrada.');
    return row;
  }

  #variants(broadcastId: string): Promise<VariantRow[]> {
    return this.#deps.db
      .select()
      .from(broadcastVariants)
      .where(eq(broadcastVariants.broadcastId, broadcastId))
      .orderBy(asc(broadcastVariants.position));
  }

  async #serialize(row: BroadcastRow) {
    return serializeBroadcast(row, await this.#variants(row.id));
  }

  async list(actor: Actor, query: z.infer<typeof broadcastQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'broadcasts.read');
    const rows = await this.#deps.db
      .select()
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.workspaceId, workspaceId),
          query.status ? eq(broadcasts.status, query.status) : undefined,
          query.cursor ? lt(broadcasts.id, query.cursor) : undefined,
        ),
      )
      .orderBy(desc(broadcasts.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const variants = page.length
      ? await this.#deps.db
          .select()
          .from(broadcastVariants)
          .where(
            inArray(
              broadcastVariants.broadcastId,
              page.map((r) => r.id),
            ),
          )
      : [];
    return {
      data: page.map((row) =>
        serializeBroadcast(
          row,
          variants.filter((v) => v.broadcastId === row.id),
        ),
      ),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'broadcasts.read');
    return this.#serialize(await this.#find(workspaceId, id));
  }

  /** Quantos contatos ativos as listas têm (sem repetir quem está em mais de uma). */
  async estimate(actor: Actor, input: z.infer<typeof audienceEstimateSchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'broadcasts.read');
    if (input.segment_id) await this.#segment(workspaceId, input.segment_id);
    return { recipients: await this.#audienceCount(workspaceId, input.list_ids, input.segment_id ?? null) };
  }

  async #segment(workspaceId: string, id: string) {
    const [row] = await this.#deps.db
      .select()
      .from(segments)
      .where(and(eq(segments.id, id), eq(segments.workspaceId, workspaceId)));
    if (!row) throw problems.unprocessable('Segmento não encontrado.');
    return row;
  }

  /** Filtro do segmento sobre `contacts c` (a definição atual, calculada na hora). */
  async #segmentFilter(workspaceId: string, segmentId: string | null) {
    if (!segmentId) return sql`true`;
    const segment = await this.#segment(workspaceId, segmentId);
    return this.#deps.segments.where(workspaceId, segment.definition);
  }

  async #audienceCount(workspaceId: string, listIds: readonly string[], segmentId: string | null): Promise<number> {
    const filter = await this.#segmentFilter(workspaceId, segmentId);
    const result = await this.#deps.db.execute<{ n: number }>(sql`
      SELECT count(DISTINCT c.id)::int AS n
      FROM subscriptions s
      JOIN contacts c ON c.id = s.contact_id
      WHERE s.list_id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(listIds)}::jsonb))
        AND s.status = 'active'
        AND c.workspace_id = ${workspaceId}::uuid
        AND ${filter}`);
    return result.rows[0]?.n ?? 0;
  }

  // --- Escrita ---------------------------------------------------------------------------------

  async #validate(workspaceId: string, input: BroadcastInput): Promise<void> {
    if (input.variants.length > 1 !== Boolean(input.ab_test)) {
      throw problems.unprocessable(
        'Teste A/B: informe de 2 a 4 variações junto com a configuração do teste (ou uma variação, sem teste).',
      );
    }
    const found = await this.#deps.db
      .select({ id: lists.id })
      .from(lists)
      .where(and(eq(lists.workspaceId, workspaceId), inArray(lists.id, input.list_ids)));
    if (found.length !== new Set(input.list_ids).size) throw problems.unprocessable('Lista não encontrada.');
    if (input.segment_id) await this.#segment(workspaceId, input.segment_id);
    await this.#deps.senders.resolve(workspaceId, input.sender_id);
    for (const variant of input.variants) {
      await this.#deps.templates.compiled(workspaceId, variant.template_id);
      if (variant.subject) {
        try {
          prepareTemplate({ subject: variant.subject, preheader: '', html: '', text: '' });
        } catch (error) {
          if (error instanceof TemplateError) throw templateProblem(error.issues);
          throw error;
        }
      }
    }
  }

  async #replaceVariants(executor: DbExecutor, broadcastId: string, variants: BroadcastInput['variants']) {
    await executor.delete(broadcastVariants).where(eq(broadcastVariants.broadcastId, broadcastId));
    await executor.insert(broadcastVariants).values(
      variants.map((variant, index) => ({
        id: uuidv7(),
        broadcastId,
        label: LABELS[index] ?? String(index + 1),
        position: index,
        templateId: variant.template_id,
        subject: variant.subject ?? null,
      })),
    );
  }

  async create(actor: Actor, input: BroadcastInput) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', { action: 'broadcasts.create' });
    await this.#validate(workspaceId, input);
    const id = uuidv7();
    const now = this.#deps.clock.now();
    await this.#deps.db.transaction(async (tx) => {
      await tx.insert(broadcasts).values({
        id,
        workspaceId,
        name: input.name,
        listIds: [...new Set(input.list_ids)],
        segmentId: input.segment_id ?? null,
        senderId: input.sender_id,
        utm: input.utm ?? {},
        trackOpens: input.track_opens ?? true,
        trackClicks: input.track_clicks ?? true,
        abTest: input.ab_test ?? null,
        createdByUserId: actor.kind === 'user' ? actor.userId : null,
        createdAt: now,
        updatedAt: now,
      });
      await this.#replaceVariants(tx, id, input.variants);
      await recordAudit(tx, actor, {
        action: 'broadcasts.create',
        targetType: 'broadcast',
        targetId: id,
        details: { name: input.name },
      });
    });
    return this.#serialize(await this.#find(workspaceId, id));
  }

  async update(actor: Actor, id: string, input: z.infer<typeof broadcastUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', {
      action: 'broadcasts.update',
      targetType: 'broadcast',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    if (!EDITABLE.includes(row.status)) {
      throw problems.conflict('Só dá para editar a campanha antes do envio (rascunho ou agendada).');
    }
    const current = await this.#variants(id);
    const merged: BroadcastInput = {
      name: input.name ?? row.name,
      list_ids: input.list_ids ?? row.listIds,
      segment_id: input.segment_id === undefined ? row.segmentId : input.segment_id,
      sender_id: input.sender_id ?? row.senderId,
      variants: input.variants ?? current.map((v) => ({ template_id: v.templateId, subject: v.subject })),
      ab_test: input.ab_test === undefined ? row.abTest : input.ab_test,
      utm: input.utm ?? row.utm,
      track_opens: input.track_opens ?? row.trackOpens,
      track_clicks: input.track_clicks ?? row.trackClicks,
    };
    await this.#validate(workspaceId, merged);
    await this.#deps.db.transaction(async (tx) => {
      await tx
        .update(broadcasts)
        .set({
          name: merged.name,
          listIds: [...new Set(merged.list_ids)],
          segmentId: merged.segment_id ?? null,
          senderId: merged.sender_id,
          utm: merged.utm ?? {},
          trackOpens: merged.track_opens ?? true,
          trackClicks: merged.track_clicks ?? true,
          abTest: merged.ab_test ?? null,
          updatedAt: this.#deps.clock.now(),
        })
        .where(eq(broadcasts.id, id));
      if (input.variants) await this.#replaceVariants(tx, id, input.variants);
      await recordAudit(tx, actor, { action: 'broadcasts.update', targetType: 'broadcast', targetId: id });
    });
    return this.#serialize(await this.#find(workspaceId, id));
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', {
      action: 'broadcasts.delete',
      targetType: 'broadcast',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    if (row.startedAt) {
      throw problems.conflict('Campanha que já começou a sair fica no histórico (dá para cancelar o restante).');
    }
    await this.#deps.db.delete(broadcasts).where(eq(broadcasts.id, id));
    await recordAudit(this.#deps.db, actor, { action: 'broadcasts.delete', targetType: 'broadcast', targetId: id });
  }

  // --- Estados ---------------------------------------------------------------------------------

  /** Confere o que precisa estar certo para sair: remetente verificado, templates, provedor, cota. */
  async #ensureSendable(row: BroadcastRow): Promise<void> {
    if (!this.#deps.runtime.adapter) {
      throw problems.badRequest('Nenhum provedor de envio está configurado para esta conta.');
    }
    const { domain } = await this.#deps.senders.resolve(row.workspaceId, row.senderId);
    if (domain.status !== 'verified') {
      throw problems.unprocessable(
        `O domínio ${domain.domain} do remetente ainda não foi verificado. Nenhum email sai em nome dele antes disso.`,
      );
    }
    for (const variant of await this.#variants(row.id)) {
      if (variant.templateVersion === null) await this.#deps.templates.compiled(row.workspaceId, variant.templateId);
    }
    if (!row.preparedAt) {
      const audience = await this.#audienceCount(row.workspaceId, row.listIds, row.segmentId);
      if (audience === 0) throw problems.unprocessable('As listas escolhidas não têm contatos inscritos.');
      await this.#deps.usage.ensureEmailQuota(audience);
    }
  }

  async changeState(actor: Actor, id: string, input: z.infer<typeof broadcastStateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', {
      action: `broadcasts.${input.status}`,
      targetType: 'broadcast',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    if (!TRANSITIONS[row.status].includes(input.status)) {
      throw problems.conflict(`A campanha está "${row.status}" e não pode passar para "${input.status}".`);
    }
    const now = this.#deps.clock.now();
    let set: Partial<typeof broadcasts.$inferInsert> = { status: input.status, updatedAt: now };
    switch (input.status) {
      case 'scheduled': {
        const timezone = input.timezone ?? row.timezone;
        if (!isValidTimeZone(timezone)) throw problems.unprocessable(`Fuso horário desconhecido: ${timezone}.`);
        const at = input.scheduled_at
          ? new Date(input.scheduled_at)
          : input.scheduled_local
            ? zonedTimeToInstant(input.scheduled_local, timezone)
            : null;
        if (!at) throw problems.unprocessable('Informe quando enviar (scheduled_at ou scheduled_local + timezone).');
        if (at.getTime() <= now.getTime() + 60_000) {
          throw problems.unprocessable('Agende para pelo menos um minuto à frente (ou envie agora).');
        }
        await this.#ensureSendable(row);
        set = { ...set, scheduledAt: at, timezone };
        break;
      }
      case 'sending':
        await this.#ensureSendable(row);
        set = { ...set, startedAt: row.startedAt ?? now, pausedAt: null, failureReason: null };
        break;
      case 'paused':
        set = { ...set, pausedAt: now };
        break;
      case 'canceled':
        set = { ...set, canceledAt: now };
        break;
      case 'draft':
        set = { ...set, scheduledAt: null };
        break;
    }
    const [updated] = await this.#deps.db
      .update(broadcasts)
      .set(set)
      .where(and(eq(broadcasts.id, id), eq(broadcasts.status, row.status)))
      .returning();
    if (!updated) throw problems.conflict('A campanha mudou de estado ao mesmo tempo. Atualize e tente de novo.');
    if (input.status === 'canceled') {
      await this.#deps.db
        .update(broadcastRecipients)
        .set({ status: 'canceled', updatedAt: now })
        .where(and(eq(broadcastRecipients.broadcastId, id), eq(broadcastRecipients.status, 'pending')));
    }
    await recordAudit(this.#deps.db, actor, {
      action: `broadcasts.${input.status}`,
      targetType: 'broadcast',
      targetId: id,
      details: { from: row.status },
    });
    if (input.status === 'sending') await this.#kick(id);
    return this.#serialize(updated);
  }

  #kick(id: string, startAfterSeconds?: number): Promise<void> {
    return this.#deps.queue.send(
      QUEUES.broadcastSend,
      { broadcast_id: id },
      startAfterSeconds ? { startAfterSeconds } : {},
    );
  }

  /** Agendadas que chegaram na hora (job a cada minuto). */
  async startDue(): Promise<number> {
    const now = this.#deps.clock.now();
    const due = await this.#deps.db
      .update(broadcasts)
      .set({ status: 'sending', startedAt: now, updatedAt: now })
      .where(and(eq(broadcasts.status, 'scheduled'), lte(broadcasts.scheduledAt, now)))
      .returning({ id: broadcasts.id });
    for (const { id } of due) await this.#kick(id);
    return due.length;
  }

  async chooseWinner(actor: Actor, id: string, variantId: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', {
      action: 'broadcasts.choose_winner',
      targetType: 'broadcast',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    if (!row.abTest || (row.abState !== 'testing' && row.abState !== 'waiting')) {
      throw problems.conflict('Esta campanha não está esperando a escolha da variação vencedora.');
    }
    const variants = await this.#variants(id);
    if (!variants.some((v) => v.id === variantId)) throw problems.unprocessable('Variação não encontrada.');
    await this.#applyWinner(row, variantId);
    await recordAudit(this.#deps.db, actor, {
      action: 'broadcasts.choose_winner',
      targetType: 'broadcast',
      targetId: id,
      details: { variant_id: variantId },
    });
    return this.#serialize(await this.#find(workspaceId, id));
  }

  async #applyWinner(row: BroadcastRow, variantId: string): Promise<void> {
    const now = this.#deps.clock.now();
    const decided = await this.#deps.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(broadcasts)
        .set({ abState: 'decided', winnerVariantId: variantId, updatedAt: now })
        .where(and(eq(broadcasts.id, row.id), inArray(broadcasts.abState, ['testing', 'waiting'])))
        .returning();
      if (!updated) return null;
      await tx
        .update(broadcastRecipients)
        .set({ variantId, updatedAt: now })
        .where(and(eq(broadcastRecipients.broadcastId, row.id), eq(broadcastRecipients.phase, 1)));
      return updated;
    });
    if (decided?.status === 'sending') await this.#kick(row.id);
  }

  /** Fim da espera do teste A/B: escolhe pela métrica (empate fica com a primeira variação). */
  async decideAb(id: string): Promise<void> {
    const row = await this.#deps.db.query.broadcasts.findFirst({ where: eq(broadcasts.id, id) });
    if (row?.abState !== 'waiting' || !row.abTest || !row.testEndsAt) return;
    if (row.status === 'canceled') return;
    const now = this.#deps.clock.now();
    const remaining = Math.ceil((row.testEndsAt.getTime() - now.getTime()) / 1000);
    if (remaining > 0) {
      await this.#deps.queue.send(QUEUES.broadcastAbDecide, { broadcast_id: id }, { startAfterSeconds: remaining });
      return;
    }
    if (row.abTest.metric === 'manual') return;
    const stats = await this.#variantStats(id);
    const variants = await this.#variants(id);
    const metric = row.abTest.metric;
    let best = variants[0];
    let bestRate = -1;
    for (const variant of variants) {
      const s = stats.get(variant.id);
      const rate = s && s.sent > 0 ? (metric === 'open' ? s.opened : s.clicked) / s.sent : 0;
      if (rate > bestRate) {
        best = variant;
        bestRate = rate;
      }
    }
    if (best) await this.#applyWinner(row, best.id);
  }

  async #variantStats(broadcastId: string) {
    const rows = await this.#deps.db
      .select({
        variantId: messages.variantId,
        sent: count(),
        delivered: count(messages.deliveredAt),
        opened: count(messages.openedAt),
        clicked: count(messages.clickedAt),
        bounced: count(messages.bouncedAt),
        complained: count(messages.complainedAt),
        unsubscribed: count(messages.unsubscribedAt),
      })
      .from(messages)
      .where(eq(messages.broadcastId, broadcastId))
      .groupBy(messages.variantId);
    return new Map(rows.map((r) => [r.variantId ?? '', r]));
  }

  /** Destinatários que falharam nos últimos 7 dias voltam para a fila. */
  async retryFailed(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'broadcasts.write', {
      action: 'broadcasts.retry_failed',
      targetType: 'broadcast',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    if (row.status === 'canceled' || row.status === 'draft' || row.status === 'scheduled') {
      throw problems.conflict('Não há envio desta campanha para repetir.');
    }
    const now = this.#deps.clock.now();
    const since = new Date(now.getTime() - FAILED_RETENTION_DAYS * 86_400_000);
    const retried = await this.#deps.db
      .update(broadcastRecipients)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: null, error: null, failedAt: null, updatedAt: now })
      .where(
        and(
          eq(broadcastRecipients.broadcastId, id),
          eq(broadcastRecipients.status, 'failed'),
          sql`${broadcastRecipients.failedAt} >= ${since.toISOString()}::timestamptz`,
        ),
      )
      .returning({ contactId: broadcastRecipients.contactId });
    if (retried.length > 0 && (row.status === 'completed' || row.status === 'failed')) {
      await this.#deps.db
        .update(broadcasts)
        .set({ status: 'sending', completedAt: null, failureReason: null, updatedAt: now })
        .where(eq(broadcasts.id, id));
    }
    await recordAudit(this.#deps.db, actor, {
      action: 'broadcasts.retry_failed',
      targetType: 'broadcast',
      targetId: id,
      details: { recipients: retried.length },
    });
    if (retried.length > 0 && row.status !== 'paused') await this.#kick(id);
    return { recipients: retried.length };
  }

  // --- Relatório -------------------------------------------------------------------------------

  async report(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'broadcasts.read');
    const row = await this.#find(workspaceId, id);
    const variants = await this.#variants(id);
    const snapshot = row.reportSnapshot;
    const stats = snapshot
      ? new Map(snapshot.variants.map((r) => [r.variantId ?? '', r]))
      : await this.#variantStats(id);
    const queueRows = await this.#deps.db
      .select({ status: broadcastRecipients.status, n: count() })
      .from(broadcastRecipients)
      .where(eq(broadcastRecipients.broadcastId, id))
      .groupBy(broadcastRecipients.status);
    const queue = Object.fromEntries(queueRows.map((r) => [r.status, r.n])) as Partial<Record<RecipientStatus, number>>;
    const zero = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0, unsubscribed: 0 };
    const totals = { ...zero };
    for (const s of stats.values()) {
      for (const key of Object.keys(zero) as (keyof typeof zero)[]) totals[key] += s[key];
    }
    const links = snapshot?.links ?? (await this.#links(id));
    return {
      broadcast: serializeBroadcast(row, variants),
      recipients: row.recipientsCount ?? 0,
      queue: {
        pending: (queue.pending ?? 0) + (queue.sending ?? 0),
        failed: queue.failed ?? 0,
        skipped: queue.skipped ?? 0,
        canceled: queue.canceled ?? 0,
      },
      funnel: totals,
      variants: variants.map((v) => ({ id: v.id, label: v.label, ...zero, ...stats.get(v.id) })),
      links: links.map((l) => ({ url: l.url, clicks: l.clicks, unique_clicks: l.unique })),
      ...(snapshot ? { frozen_at: snapshot.frozen_at } : {}),
    };
  }

  /**
   * Congela o relatório (funil por variante e links) antes de a retenção apagar as mensagens. Só a
   * primeira vez vale: depois disso o relatório vem do que foi congelado.
   */
  async freezeReport(broadcastId: string): Promise<void> {
    const stats = await this.#variantStats(broadcastId);
    const snapshot: BroadcastReportSnapshot = {
      variants: [...stats.values()],
      links: await this.#links(broadcastId),
      frozen_at: this.#deps.clock.now().toISOString(),
    };
    await this.#deps.db
      .update(broadcasts)
      .set({ reportSnapshot: snapshot })
      .where(and(eq(broadcasts.id, broadcastId), isNull(broadcasts.reportSnapshot)));
  }

  async #links(id: string) {
    return this.#deps.db
      .select({
        url: sql<string>`${messageEvents.data}->>'url'`,
        clicks: count(),
        unique: sql<number>`count(distinct ${messageEvents.messageId})::int`,
      })
      .from(messageEvents)
      .innerJoin(messages, eq(messages.id, messageEvents.messageId))
      .where(and(eq(messages.broadcastId, id), eq(messageEvents.kind, 'click')))
      .groupBy(sql`${messageEvents.data}->>'url'`)
      .orderBy(desc(count()));
  }

  /** Quem chegou a cada etapa (paginado). */
  async recipients(actor: Actor, id: string, query: z.infer<typeof recipientQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'broadcasts.read');
    await this.#find(workspaceId, id);
    const { stage, limit } = query;
    if (stage === 'failed' || stage === 'pending' || stage === 'skipped') {
      const rows = await this.#deps.db
        .select()
        .from(broadcastRecipients)
        .where(
          and(
            eq(broadcastRecipients.broadcastId, id),
            stage === 'pending'
              ? inArray(broadcastRecipients.status, ['pending', 'sending'])
              : eq(broadcastRecipients.status, stage),
            query.cursor ? sql`${broadcastRecipients.contactId} > ${query.cursor}::uuid` : undefined,
          ),
        )
        .orderBy(asc(broadcastRecipients.contactId))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      return {
        data: page.map((r) => ({
          contact_id: r.contactId,
          email: r.email,
          message_id: r.messageId,
          status: r.status,
          error: r.error,
          at: (r.failedAt ?? r.updatedAt).toISOString(),
        })),
        next_cursor: rows.length > limit ? (page.at(-1)?.contactId ?? null) : null,
      };
    }
    const field = (
      {
        sent: 'sentAt',
        delivered: 'deliveredAt',
        opened: 'openedAt',
        clicked: 'clickedAt',
        bounced: 'bouncedAt',
        complained: 'complainedAt',
        unsubscribed: 'unsubscribedAt',
      } as const
    )[stage];
    const column = messages[field];
    const rows = await this.#deps.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.broadcastId, id),
          isNotNull(column),
          query.cursor ? sql`${messages.id} > ${query.cursor}::uuid` : undefined,
        ),
      )
      .orderBy(asc(messages.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    return {
      data: page.map((m) => ({
        contact_id: m.contactId,
        email: m.toEmail,
        message_id: m.id,
        status: m.status,
        error: m.error,
        at: (m[field] ?? m.createdAt).toISOString(),
      })),
      next_cursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  // --- Envio (worker) --------------------------------------------------------------------------

  /** Congela a audiência (uma vez): listas → destinatários, amostra do teste A/B, versões dos templates. */
  async #prepare(row: BroadcastRow): Promise<BroadcastRow | null> {
    const { db, clock } = this.#deps;
    const segmentFilter = await this.#segmentFilter(row.workspaceId, row.segmentId);
    const result = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(broadcasts).where(eq(broadcasts.id, row.id)).for('update');
      if (!locked || locked.preparedAt) return locked ?? null;
      const now = clock.now();
      const variants = await tx
        .select()
        .from(broadcastVariants)
        .where(eq(broadcastVariants.broadcastId, row.id))
        .orderBy(asc(broadcastVariants.position));
      for (const variant of variants) {
        if (variant.templateVersion !== null) continue;
        const { template } = await this.#deps.templates.compiled(row.workspaceId, variant.templateId);
        await tx
          .update(broadcastVariants)
          .set({ templateVersion: template.currentVersion })
          .where(eq(broadcastVariants.id, variant.id));
      }
      const single = variants.length === 1 ? (variants[0]?.id ?? null) : null;
      const listJson = JSON.stringify(locked.listIds);
      const inserted = await tx.execute(sql`
        INSERT INTO broadcast_recipients (broadcast_id, contact_id, email, variant_id, phase, status, updated_at)
        SELECT DISTINCT ON (c.id) ${row.id}::uuid, c.id, c.email, ${single}::uuid, 1, 'pending', ${now.toISOString()}::timestamptz
        FROM subscriptions s
        JOIN contacts c ON c.id = s.contact_id
        WHERE s.list_id IN (SELECT value::uuid FROM jsonb_array_elements_text(${listJson}::jsonb))
          AND s.status = 'active'
          AND c.workspace_id = ${row.workspaceId}::uuid
          AND ${segmentFilter}
        ON CONFLICT DO NOTHING`);
      const total = inserted.rowCount ?? 0;
      let abState = null as 'testing' | null;
      if (locked.abTest && variants.length > 1) {
        abState = 'testing';
        const k = variants.length;
        const sample = Math.min(total, Math.max(k, Math.round((total * locked.abTest.sample_percent) / 100)));
        const ids = JSON.stringify(variants.map((v) => v.id));
        await tx.execute(sql`
          WITH sample AS (
            SELECT contact_id, row_number() OVER (ORDER BY md5(contact_id::text || ${row.id})) AS n
            FROM broadcast_recipients
            WHERE broadcast_id = ${row.id}::uuid
            ORDER BY md5(contact_id::text || ${row.id})
            LIMIT ${sample}
          )
          UPDATE broadcast_recipients r
          SET phase = 0, variant_id = ((${ids}::jsonb) ->> ((s.n - 1) % ${k})::int)::uuid
          FROM sample s
          WHERE r.broadcast_id = ${row.id}::uuid AND r.contact_id = s.contact_id`);
      }
      const [prepared] = await tx
        .update(broadcasts)
        .set({ preparedAt: now, recipientsCount: total, abState, updatedAt: now })
        .where(eq(broadcasts.id, row.id))
        .returning();
      return prepared ?? null;
    });
    // Milhares de linhas novas: estatísticas na hora, antes do autovacuum, para os planos dos lotes.
    await db.execute(sql`ANALYZE broadcast_recipients`);
    return result;
  }

  async #fail(id: string, reason: string): Promise<ChunkOutcome> {
    await this.#deps.db
      .update(broadcasts)
      .set({ status: 'failed', failureReason: reason, updatedAt: this.#deps.clock.now() })
      .where(and(eq(broadcasts.id, id), eq(broadcasts.status, 'sending')));
    return 'stopped';
  }

  async #status(id: string): Promise<BroadcastStatus | null> {
    const [row] = await this.#deps.db
      .select({ status: broadcasts.status })
      .from(broadcasts)
      .where(eq(broadcasts.id, id));
    return row?.status ?? null;
  }

  /** Nada mais para pegar agora: espera retentativas, abre a espera do A/B ou conclui. */
  async #settle(row: BroadcastRow, phases: number[]): Promise<ChunkOutcome> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const [left] = await db
      .select({
        pending: sql<number>`count(*) filter (where ${broadcastRecipients.status} = 'pending')::int`,
        sending: sql<number>`count(*) filter (where ${broadcastRecipients.status} = 'sending')::int`,
        next: sql<
          string | null
        >`min(${broadcastRecipients.nextAttemptAt}) filter (where ${broadcastRecipients.status} = 'pending')`,
      })
      .from(broadcastRecipients)
      .where(and(eq(broadcastRecipients.broadcastId, row.id), inArray(broadcastRecipients.phase, phases)));
    if ((left?.pending ?? 0) > 0) {
      const next = left?.next ? new Date(left.next).getTime() : now.getTime() + 60_000;
      await this.#kick(row.id, Math.max(1, Math.ceil((next - now.getTime()) / 1000)));
      return 'waiting';
    }
    if ((left?.sending ?? 0) > 0) {
      // Lote de um worker que caiu: depois de 10 min, volta para a fila.
      await db
        .update(broadcastRecipients)
        .set({ status: 'pending', claimedAt: null, updatedAt: now })
        .where(
          and(
            eq(broadcastRecipients.broadcastId, row.id),
            eq(broadcastRecipients.status, 'sending'),
            lt(broadcastRecipients.claimedAt, new Date(now.getTime() - STALE_CLAIM_MS)),
          ),
        );
      await this.#kick(row.id, 60);
      return 'waiting';
    }
    if (row.abTest && row.abState === 'testing') {
      const endsAt = new Date(now.getTime() + row.abTest.wait_hours * 3_600_000);
      await db
        .update(broadcasts)
        .set({ abState: 'waiting', testEndsAt: endsAt, updatedAt: now })
        .where(and(eq(broadcasts.id, row.id), eq(broadcasts.abState, 'testing')));
      await this.#deps.queue.send(
        QUEUES.broadcastAbDecide,
        { broadcast_id: row.id },
        { startAfterSeconds: row.abTest.wait_hours * 3600 },
      );
      return 'waiting';
    }
    await db
      .update(broadcasts)
      .set({ status: 'completed', completedAt: now, updatedAt: now })
      .where(and(eq(broadcasts.id, row.id), eq(broadcasts.status, 'sending')));
    return 'done';
  }

  /**
   * Pega até `limit` pendentes. A CTE materializada (com SKIP LOCKED) é avaliada uma vez: dois workers
   * nunca pegam o mesmo destinatário, e o plano não depende das estatísticas da tabela.
   */
  async #claim(id: string, phases: number[], limit: number): Promise<Claimed[]> {
    const now = this.#deps.clock.now().toISOString();
    const result = await this.#deps.db.execute<{
      contact_id: string;
      email: string;
      variant_id: string | null;
      attempts: number;
    }>(sql`
      WITH picked AS MATERIALIZED (
        SELECT contact_id
        FROM broadcast_recipients
        WHERE broadcast_id = ${id}::uuid
          AND status = 'pending'
          AND phase IN (SELECT value::smallint FROM jsonb_array_elements_text(${JSON.stringify(phases)}::jsonb))
          AND variant_id IS NOT NULL
          AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}::timestamptz)
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE broadcast_recipients AS r
      SET status = 'sending', claimed_at = ${now}::timestamptz
      FROM picked
      WHERE r.broadcast_id = ${id}::uuid AND r.contact_id = picked.contact_id
      RETURNING r.contact_id, r.email, r.variant_id, r.attempts`);
    return result.rows.map((row) => ({
      contactId: row.contact_id,
      email: row.email,
      variantId: row.variant_id,
      attempts: row.attempts,
    }));
  }

  async #release(id: string, contactIds: readonly string[]): Promise<void> {
    if (contactIds.length === 0) return;
    await this.#deps.db
      .update(broadcastRecipients)
      .set({ status: 'pending', claimedAt: null })
      .where(
        and(
          eq(broadcastRecipients.broadcastId, id),
          eq(broadcastRecipients.status, 'sending'),
          inArray(broadcastRecipients.contactId, [...contactIds]),
        ),
      );
  }

  /**
   * Grava o resultado de um trecho do lote num comando só (mensagens, conteúdo para o clique,
   * eventos e a fila). Um comando por trecho mantém o envio rápido mesmo com o banco longe.
   */
  async #flush(row: BroadcastRow, from: FromIdentity, outcomes: Outcome[], sent: SentRecord[]): Promise<void> {
    if (outcomes.length === 0) return;
    const at = this.#deps.clock.now();
    const now = at.toISOString();
    // Mensagens, eventos e os webhooks `email.sent` entram juntos (mesma transação da saída).
    await this.#deps.db.transaction(async (tx) => {
      await tx.execute(sql`
      WITH sent AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(sent)}::jsonb) AS s(
          id uuid, contact_id uuid, variant_id uuid, template_id uuid, template_version int, to_email text,
          subject text, provider_message_id text, attempts int, track_opens boolean, track_clicks boolean,
          links text[], event_id uuid, contact_event_id uuid)
      ),
      new_messages AS (
        INSERT INTO messages (id, workspace_id, stream, contact_id, template_id, template_version, from_email,
          from_name, reply_to, to_email, subject, status, provider_message_id, attempts, track_opens, track_clicks,
          created_at, sent_at, broadcast_id, variant_id)
        SELECT id, ${row.workspaceId}::uuid, 'marketing', contact_id, template_id, template_version, ${from.email},
          ${from.name}, ${from.replyTo}, to_email, subject, 'sent', provider_message_id, attempts, track_opens,
          track_clicks, ${now}::timestamptz, ${now}::timestamptz, ${row.id}::uuid, variant_id
        FROM sent
        RETURNING id
      ),
      new_payloads AS (
        INSERT INTO message_payloads (message_id, html, text, links)
        SELECT id, '', '', links FROM sent
      ),
      new_events AS (
        INSERT INTO message_events (id, message_id, workspace_id, kind, data, occurred_at)
        SELECT event_id, id, ${row.workspaceId}::uuid, 'sent',
          jsonb_build_object('provider_message_id', provider_message_id), ${now}::timestamptz
        FROM sent
      ),
      new_contact_events AS (
        INSERT INTO contact_events (id, workspace_id, contact_id, kind, data, occurred_at)
        SELECT contact_event_id, ${row.workspaceId}::uuid, contact_id, 'message.sent',
          jsonb_build_object('message_id', id, 'subject', subject, 'stream', 'marketing', 'broadcast_id', ${row.id}::text),
          ${now}::timestamptz
        FROM sent
      )
      UPDATE broadcast_recipients AS r
      SET status = v.status, message_id = v.message_id, error = v.error, attempts = v.attempts,
          next_attempt_at = v.next_attempt_at, failed_at = v.failed_at, claimed_at = NULL,
          updated_at = ${now}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(outcomes)}::jsonb) AS v(
        contact_id uuid, status text, message_id uuid, error text, attempts int,
        next_attempt_at timestamptz, failed_at timestamptz)
      WHERE r.broadcast_id = ${row.id}::uuid AND r.contact_id = v.contact_id`);
      await emitMessagesSent(
        tx,
        row.workspaceId,
        sent.map((s) => ({ id: s.id, providerMessageId: s.provider_message_id })),
        at,
      );
    });
    if (sent.length > 0) await this.#deps.usage.recordSending({ sent: sent.length });
  }

  async #compiledVariants(row: BroadcastRow): Promise<Map<string, PreparedVariant>> {
    const out = new Map<string, PreparedVariant>();
    for (const variant of await this.#variants(row.id)) {
      if (variant.templateVersion === null) continue;
      const version = await this.#deps.templates.versionRow(variant.templateId, variant.templateVersion);
      try {
        out.set(variant.id, {
          row: variant,
          prepared: prepareTemplate({
            subject: variant.subject ?? version.subject,
            preheader: version.preheader,
            html: version.compiledHtml,
            text: version.compiledText,
          }),
        });
      } catch (error) {
        // Variação quebrada: os destinatários dela falham com o motivo, os outros seguem.
        if (!(error instanceof TemplateError)) throw error;
      }
    }
    return out;
  }

  /**
   * Um lote: pega destinatários pendentes (SKIP LOCKED: dois workers nunca pegam o mesmo), envia
   * respeitando o ritmo e grava o resultado a cada 50. Pausa ou cancelamento param no próximo ponto de
   * gravação, e o que não saiu volta para `pending`.
   */
  async sendChunk(id: string): Promise<ChunkOutcome> {
    const { db, clock } = this.#deps;
    let row = await db.query.broadcasts.findFirst({ where: eq(broadcasts.id, id) });
    if (row?.status !== 'sending') return 'stopped';
    if (!row.preparedAt) {
      try {
        row = (await this.#prepare(row)) ?? undefined;
      } catch (error) {
        return this.#fail(id, error instanceof Error ? error.message : String(error));
      }
      if (row?.status !== 'sending') return 'stopped';
      if (row.recipientsCount === 0) return this.#settle(row, [0, 1]);
      try {
        await this.#deps.usage.ensureEmailQuota(row.recipientsCount ?? 0);
      } catch (error) {
        if (error instanceof HttpProblem) return this.#fail(id, error.message);
        throw error;
      }
    }
    if (row.abState === 'waiting') return 'waiting';
    const phases = row.abTest && row.abState !== 'decided' ? [0] : [0, 1];

    const silo = await db.query.siloSettings.findFirst({
      columns: { suspension: true },
      where: eq(siloSettings.id, 1),
    });
    if (silo?.suspension) {
      await this.#kick(id, 15 * 60);
      return 'waiting';
    }
    const adapter = this.#deps.runtime.adapter;
    if (!adapter) return this.#fail(id, 'Nenhum provedor de envio configurado.');
    let resolved;
    try {
      resolved = await this.#deps.senders.resolve(row.workspaceId, row.senderId);
    } catch {
      return this.#fail(id, 'O remetente da campanha não existe mais.');
    }
    const { sender, domain } = resolved;
    if (domain.status !== 'verified') {
      return this.#fail(id, `O domínio ${domain.domain} do remetente não está verificado nesta conta.`);
    }
    if (!this.#deps.breaker.allow()) {
      await this.#kick(id, 30);
      return 'waiting';
    }
    await this.#deps.refreshRate();

    // Tamanho do lote: cerca de um minuto no ritmo atual; o aquecimento do domínio limita o dia.
    let limit = Math.min(500, Math.max(20, Math.round(this.#deps.limiter.rate * 60)));
    const cap = warmupDailyCap(domain.verifiedAt, clock.now());
    if (cap !== null) {
      const remaining = cap - (await marketingSentToday(db, clock, domain.domain));
      if (remaining <= 0) {
        const now = clock.now();
        const tomorrow = new Date(now.getTime() + 86_400_000);
        const start = startOfCalendarDay(tomorrow);
        await this.#kick(id, Math.max(60, Math.ceil((start.getTime() - now.getTime()) / 1000)));
        return 'waiting';
      }
      limit = Math.min(limit, remaining);
    }

    const claimed = await this.#claim(id, phases, limit);
    if (claimed.length === 0) return this.#settle(row, phases);

    const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, row.workspaceId) });
    if (!workspace) {
      await this.#release(
        id,
        claimed.map((c) => c.contactId),
      );
      return this.#fail(id, 'Workspace não encontrado.');
    }
    const variants = await this.#compiledVariants(row);
    const contactIds = claimed.map((c) => c.contactId);
    const contactRows = await db.select().from(contacts).where(inArray(contacts.id, contactIds));
    const contactById = new Map(contactRows.map((c) => [c.id, c]));
    const stillSubscribed = new Set(
      (
        await db
          .selectDistinct({ contactId: subscriptions.contactId })
          .from(subscriptions)
          .where(
            and(
              inArray(subscriptions.contactId, contactIds),
              inArray(subscriptions.listId, row.listIds),
              eq(subscriptions.status, 'active'),
            ),
          )
      ).map((r) => r.contactId),
    );
    const suppression = await this.#deps.suppressions.stateForMany(
      db,
      row.workspaceId,
      claimed.map((c) => c.email),
    );
    const trackingBase = workspace.trackingDomain ? `https://${workspace.trackingDomain}` : this.#deps.publicUrl;
    const listForLink = row.listIds.length === 1 ? (row.listIds[0] ?? null) : null;

    let outcomes: Outcome[] = [];
    let sent: SentRecord[] = [];
    const from: FromIdentity = { email: sender.email, name: sender.name, replyTo: sender.replyTo };
    let processed = 0;
    let stopped = false;
    for (const recipient of claimed) {
      if (processed > 0 && processed % FLUSH_EVERY === 0) {
        await this.#flush(row, from, outcomes, sent);
        outcomes = [];
        sent = [];
        if ((await this.#status(id)) !== 'sending') {
          stopped = true;
          break;
        }
      }
      if (!this.#deps.breaker.allow()) {
        stopped = true;
        break;
      }
      processed += 1;
      const base = { contact_id: recipient.contactId, message_id: null, next_attempt_at: null, failed_at: null };
      const contact = contactById.get(recipient.contactId);
      const variant = recipient.variantId ? variants.get(recipient.variantId) : undefined;
      const state = suppression.get(recipient.email.trim().toLowerCase());
      if (!contact || !stillSubscribed.has(recipient.contactId) || state?.global) {
        const reason = !contact
          ? 'Contato excluído.'
          : state?.global
            ? `Destinatário suprimido (${state.global}).`
            : 'Saiu da lista antes do envio.';
        outcomes.push({ ...base, status: 'skipped', error: reason, attempts: recipient.attempts });
        continue;
      }
      if (!variant) {
        outcomes.push({
          ...base,
          status: 'failed',
          error: 'Variação sem template.',
          attempts: recipient.attempts,
          failed_at: clock.now().toISOString(),
        });
        continue;
      }
      const messageId = uuidv7();
      const link = { workspaceId: row.workspaceId, contactId: contact.id, listId: listForLink, messageId };
      const unsubscribeUrl = this.#deps.publicLists.unsubscribeUrl(link);
      const preferencesUrl = this.#deps.publicLists.preferencesUrl(link);
      let rendered;
      try {
        rendered = await variant.prepared.render({
          ...templateVariables(contact, contact.email, {}, workspace.name),
          unsubscribe_url: unsubscribeUrl,
          preferences_url: preferencesUrl,
        });
      } catch (error) {
        const reason = error instanceof TemplateError ? error.issues.map((i) => i.message).join('; ') : String(error);
        outcomes.push({
          ...base,
          status: 'failed',
          error: `Erro no template: ${reason}`,
          attempts: recipient.attempts + 1,
          failed_at: clock.now().toISOString(),
        });
        continue;
      }
      const withFooter = ensureUnsubscribeFooter(rendered, { unsubscribeUrl, preferencesUrl });
      const untracked = [unsubscribeUrl, preferencesUrl];
      const html = addUtm(
        withFooter.html,
        row.utm,
        (url) => untracked.includes(url) || url.startsWith(`${this.#deps.publicUrl}/p/`),
      );
      const opens =
        row.trackOpens && workspace.trackOpens && shouldTrack(contact.trackOpens, workspace.trackWithoutConsent);
      const clicks =
        row.trackClicks && workspace.trackClicks && shouldTrack(contact.trackClicks, workspace.trackWithoutConsent);
      const tracked = applyTracking(this.#deps.keys, html, {
        messageId,
        baseUrl: trackingBase,
        opens,
        clicks,
        untracked,
      });
      const headers = unsubscribeHeaders(unsubscribeUrl);
      await this.#deps.limiter.acquire('marketing');
      const now = clock.now();
      try {
        const result = await adapter.send(
          {
            from: { email: sender.email, name: sender.name },
            to: [{ email: contact.email }],
            ...(sender.replyTo ? { replyTo: [{ email: sender.replyTo }] } : {}),
            subject: rendered.subject,
            html: tracked.html,
            text: withFooter.text,
            headers,
            tags: { message_id: messageId, workspace_id: row.workspaceId, broadcast_id: row.id },
          },
          { tenantId: this.#deps.runtime.tenantId, stream: 'marketing' },
        );
        this.#deps.breaker.success();
        sent.push({
          id: messageId,
          contact_id: contact.id,
          variant_id: variant.row.id,
          template_id: variant.row.templateId,
          template_version: variant.row.templateVersion,
          to_email: contact.email,
          subject: rendered.subject,
          provider_message_id: result.providerMessageId,
          attempts: recipient.attempts + 1,
          track_opens: opens,
          track_clicks: clicks,
          links: tracked.links,
          event_id: uuidv7(),
          contact_event_id: uuidv7(),
        });
        outcomes.push({
          ...base,
          status: 'sent',
          message_id: messageId,
          error: null,
          attempts: recipient.attempts + 1,
        });
      } catch (error) {
        const retryable = error instanceof SendError ? error.retryable : true;
        const reason = error instanceof Error ? error.message : String(error);
        const attempts = recipient.attempts + 1;
        if (retryable) this.#deps.breaker.failure();
        if (!retryable || attempts >= MAX_SEND_ATTEMPTS) {
          outcomes.push({ ...base, status: 'failed', error: reason, attempts, failed_at: now.toISOString() });
        } else {
          const delay = Math.min(3600, RETRY_BASE_SECONDS * 2 ** (attempts - 1));
          outcomes.push({
            ...base,
            status: 'pending',
            error: reason,
            attempts,
            next_attempt_at: new Date(now.getTime() + delay * 1000).toISOString(),
          });
        }
      }
    }
    await this.#flush(row, from, outcomes, sent);
    if (stopped) {
      // O que já foi gravado saiu de `sending`; o resto do lote volta para a fila.
      const left = await db
        .select({ contactId: broadcastRecipients.contactId })
        .from(broadcastRecipients)
        .where(
          and(
            eq(broadcastRecipients.broadcastId, id),
            eq(broadcastRecipients.status, 'sending'),
            inArray(broadcastRecipients.contactId, contactIds),
          ),
        );
      await this.#release(
        id,
        left.map((l) => l.contactId),
      );
      const status = await this.#status(id);
      if (status === 'sending') {
        await this.#kick(id, 30);
        return 'waiting';
      }
      return 'stopped';
    }
    return 'more';
  }
}
