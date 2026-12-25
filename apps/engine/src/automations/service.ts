/**
 * Automações e jornadas (seção 5.11). A automação é um gatilho mais um grafo de passos; cada contato
 * que entra ganha uma **jornada**, gravada no banco: passo atual, próxima execução e histórico. O
 * motor é durável: um worker reivindica as jornadas vencidas (`FOR UPDATE SKIP LOCKED`), executa os
 * passos até a próxima espera e grava o resultado de cada passo. Pausar a automação só para de
 * reivindicar: as jornadas ficam onde estão e seguem ao reativar.
 *
 * Regras que importam:
 * - "adicionar à lista" nunca reinscreve quem saiu (ver `ListsService.addFromAutomation`);
 * - o email de um passo tem id externo derivado da jornada e do passo: um reprocessamento não duplica;
 * - o webhook é assinado (HMAC-SHA256), tenta de novo com backoff e só chama endereços públicos (SSRF).
 */
import { createHmac } from 'node:crypto';
import { renderMessage, TemplateError } from '@argos/email';
import { addDays, BILLING_TIME_ZONE, toCalendarDate, type Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { HttpProblem, problems } from '@argos/server-kit';
import { and, asc, count, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import { systemActor, type Actor } from '../access/permissions.ts';
import { ensureUnsubscribeFooter, unsubscribeHeaders } from '../broadcasts/content.ts';
import { addContactEvent, serializeContact, type ContactRow } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import {
  automations,
  contactEvents,
  contacts,
  journeys,
  journeySteps,
  lists,
  segments,
  subscriptions,
  workspaces,
  type JourneyStepOutcome,
} from '../db/schema.ts';
import type { PublicSubscriptionService } from '../lists/public.ts';
import type { ListsService } from '../lists/service.ts';
import type { MessagesService } from '../messages/service.ts';
import type { SiloKeys } from '../security/keys.ts';
import { OutboundError, postOutbound, type OutboundPolicy } from '../security/outbound.ts';
import { conditionSchema, type ConditionNode } from '../segments/conditions.ts';
import type { SegmentsService } from '../segments/service.ts';
import type { SendingRuntime } from '../sending/dispatcher.ts';
import type { SendersService } from '../sending/senders.ts';
import { shouldTrack } from '../sending/tracking.ts';
import type { TemplatesService } from '../templates/service.ts';
import { templateVariables } from '../transactional/service.ts';
import type { UsageService } from '../usage/service.ts';
import {
  conditionsOf,
  graphSchema,
  outputsOf,
  publicGraph,
  triggerSchema,
  validateGraph,
  waitMilliseconds,
  type AutomationGraph,
  type AutomationNode,
} from './graph.ts';
import type { EnrollRequest, SignalTargets } from './signals.ts';

export const automationInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  trigger: triggerSchema,
  entry_conditions: conditionSchema.nullable().optional(),
  entry_mode: z.enum(['once', 'every']).default('once'),
  goal_event: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/)
    .nullable()
    .optional(),
  graph: graphSchema.default({ start: null, nodes: [] }),
});
export const automationUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  trigger: triggerSchema.optional(),
  entry_conditions: conditionSchema.nullable().optional(),
  entry_mode: z.enum(['once', 'every']).optional(),
  goal_event: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/)
    .nullable()
    .optional(),
  graph: graphSchema.optional(),
});
export const automationStateSchema = z.object({ status: z.enum(['active', 'paused']) });
export const journeyQuerySchema = z.object({
  status: z.enum(['active', 'completed', 'exited', 'failed']).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type AutomationRow = typeof automations.$inferSelect;
type JourneyRow = typeof journeys.$inferSelect;

/** Tentativas do webhook antes de a jornada falhar; o intervalo dobra (30 s, 1 min, 2 min, 4 min). */
export const WEBHOOK_MAX_ATTEMPTS = 5;
const WEBHOOK_BASE_DELAY_MS = 30_000;
/** Passos executados por jornada numa rodada (o resto fica para a próxima). */
const MAX_STEPS_PER_RUN = 25;
/** Reivindicação parada há mais que isto volta para a fila (worker que caiu). */
const STALE_CLAIM_MS = 10 * 60_000;

function errorText(detail: Record<string, unknown> | undefined): string {
  const value = detail?.['error'];
  return typeof value === 'string' ? value : '';
}

export function serializeAutomation(row: AutomationRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    trigger: row.trigger,
    entry_conditions: row.entryConditions,
    entry_mode: row.entryMode,
    goal_event: row.goalEvent,
    graph: publicGraph(row.graph),
    activated_at: row.activatedAt?.toISOString() ?? null,
    paused_at: row.pausedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function serializeJourney(row: JourneyRow, email?: string | null) {
  return {
    id: row.id,
    automation_id: row.automationId,
    contact_id: row.contactId,
    ...(email !== undefined ? { email } : {}),
    status: row.status,
    node_id: row.nodeId,
    next_run_at: row.status === 'active' ? row.nextRunAt.toISOString() : null,
    wait_until: row.waitUntil?.toISOString() ?? null,
    attempts: row.attempts,
    exit_reason: row.exitReason,
    error: row.error,
    trigger_data: row.triggerData,
    entered_at: row.enteredAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

export interface AutomationsDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  suppressions: Suppressions;
  usage: UsageService;
  lists: ListsService;
  segments: SegmentsService;
  templates: TemplatesService;
  senders: SendersService;
  messages: MessagesService;
  publicLists: PublicSubscriptionService;
  runtime: SendingRuntime;
  publicUrl: string;
  outbound: OutboundPolicy;
}

/** Resultado de um passo: para onde a jornada vai e o que fica no histórico. */
type StepResult =
  | {
      kind: 'next';
      outcome: JourneyStepOutcome;
      branch?: string;
      to: string | null;
      detail?: Record<string, unknown>;
    }
  | { kind: 'wait'; until: Date }
  | { kind: 'retry'; at: Date; error: string }
  | {
      kind: 'end';
      status: 'completed' | 'exited' | 'failed';
      reason: string;
      outcome?: JourneyStepOutcome;
      detail?: Record<string, unknown>;
      error?: string;
    };

interface StepContext {
  journey: JourneyRow;
  automation: AutomationRow;
  contact: ContactRow;
  /** Pós-commit (email de confirmação da lista com confirmação dupla). */
  after: (() => Promise<void>)[];
}

export class AutomationsService implements SignalTargets {
  readonly #deps: AutomationsDeps;

  constructor(deps: AutomationsDeps) {
    this.#deps = deps;
  }

  async #find(workspaceId: string, id: string, executor: DbExecutor = this.#deps.db): Promise<AutomationRow> {
    const [row] = await executor
      .select()
      .from(automations)
      .where(and(eq(automations.id, id), eq(automations.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Automação não encontrada.');
    return row;
  }

  // --- Cadastro ------------------------------------------------------------------------------

  /** Segredo do webhook: cifrado na gravação; sem segredo novo na edição, fica o anterior do mesmo passo. */
  #sealGraph(graph: AutomationGraph, previous: AutomationGraph | null): AutomationGraph {
    const old = new Map((previous?.nodes ?? []).map((n) => [n.id, n]));
    return {
      start: graph.start,
      nodes: graph.nodes.map((node) => {
        if (node.type !== 'webhook') return node;
        const { secret, secret_enc: _ignored, ...config } = node.config;
        const before = old.get(node.id);
        const kept = before?.type === 'webhook' ? before.config.secret_enc : undefined;
        const sealed = secret ? this.#deps.keys.secretBox.encrypt(secret) : kept;
        return { ...node, config: { ...config, ...(sealed ? { secret_enc: sealed } : {}) } };
      }),
    };
  }

  /** Erros de estrutura e de condições (campos, listas). Na ativação também confere as referências. */
  async #validate(
    workspaceId: string,
    row: Pick<AutomationRow, 'trigger' | 'entryConditions' | 'graph'>,
    full: boolean,
  ) {
    const issues = validateGraph(row.graph);
    if (issues.length > 0) {
      throw problems.unprocessable(
        issues.join(' '),
        issues.map((message) => ({ path: 'graph', message })),
      );
    }
    if (row.entryConditions) await this.#deps.segments.validate(workspaceId, row.entryConditions, 'entry_conditions');
    for (const condition of conditionsOf(row.graph))
      await this.#deps.segments.validate(workspaceId, condition, 'graph');
    if (!full) return;

    const problemsFound: string[] = [];
    if (row.graph.start === null) problemsFound.push('Adicione pelo menos um passo.');
    const trigger = row.trigger;
    const listIds = new Set<string>();
    if (trigger.kind === 'list_joined') listIds.add(trigger.list_id);
    if (trigger.kind === 'segment_entered') {
      const [segment] = await this.#deps.db
        .select({ id: segments.id })
        .from(segments)
        .where(and(eq(segments.id, trigger.segment_id), eq(segments.workspaceId, workspaceId)));
      if (!segment) problemsFound.push('O segmento do gatilho não existe.');
    }
    if (trigger.kind === 'date' && trigger.field.startsWith('custom.')) {
      const type = (await this.#fieldTypes(workspaceId)).get(trigger.field.slice('custom.'.length));
      if (type !== 'date') problemsFound.push(`O campo ${trigger.field} não é um campo de data.`);
    }
    for (const node of row.graph.nodes) {
      if (node.type === 'list_add' || node.type === 'list_remove' || node.type === 'list_status') {
        listIds.add(node.config.list_id);
      }
      if (node.type === 'send_email') {
        if (node.config.list_id) listIds.add(node.config.list_id);
        try {
          await this.#deps.templates.compiled(workspaceId, node.config.template_id);
        } catch {
          problemsFound.push(`O template do passo "${node.label ?? node.id}" não existe.`);
        }
        try {
          await this.#deps.senders.resolve(workspaceId, node.config.sender_id);
        } catch {
          problemsFound.push(`O remetente do passo "${node.label ?? node.id}" não existe.`);
        }
      }
    }
    if (listIds.size > 0) {
      const found = await this.#deps.db
        .select({ id: lists.id })
        .from(lists)
        .where(and(eq(lists.workspaceId, workspaceId), inArray(lists.id, [...listIds])));
      const known = new Set(found.map((l) => l.id));
      for (const id of listIds) if (!known.has(id)) problemsFound.push(`A lista ${id} não existe neste workspace.`);
    }
    if (problemsFound.length > 0) {
      throw problems.unprocessable(
        problemsFound.join(' '),
        problemsFound.map((message) => ({ path: 'graph', message })),
      );
    }
  }

  async #fieldTypes(workspaceId: string) {
    const rows = await this.#deps.db.execute<{ key: string; type: string }>(
      sql`SELECT key, type::text AS type FROM custom_fields WHERE workspace_id = ${workspaceId}::uuid`,
    );
    return new Map(rows.rows.map((r) => [r.key, r.type]));
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'automations.read');
    const rows = await this.#deps.db
      .select()
      .from(automations)
      .where(eq(automations.workspaceId, workspaceId))
      .orderBy(desc(automations.createdAt));
    const counts = rows.length
      ? await this.#deps.db
          .select({ automationId: journeys.automationId, status: journeys.status, n: count() })
          .from(journeys)
          .where(
            inArray(
              journeys.automationId,
              rows.map((r) => r.id),
            ),
          )
          .groupBy(journeys.automationId, journeys.status)
      : [];
    return {
      data: rows.map((row) => {
        const mine = counts.filter((c) => c.automationId === row.id);
        const of = (status: string) => mine.find((c) => c.status === status)?.n ?? 0;
        return {
          ...serializeAutomation(row),
          journeys: { active: of('active'), completed: of('completed'), exited: of('exited'), failed: of('failed') },
        };
      }),
    };
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'automations.read');
    return serializeAutomation(await this.#find(workspaceId, id));
  }

  async create(actor: Actor, input: z.infer<typeof automationInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'automations.write', { action: 'automations.create' });
    const graph = this.#sealGraph(input.graph, null);
    const draft = { trigger: input.trigger, entryConditions: input.entry_conditions ?? null, graph };
    await this.#validate(workspaceId, draft, false);
    const id = uuidv7();
    const now = this.#deps.clock.now();
    await this.#deps.db.transaction(async (tx) => {
      await tx.insert(automations).values({
        id,
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        ...draft,
        entryMode: input.entry_mode,
        goalEvent: input.goal_event ?? null,
        createdAt: now,
        updatedAt: now,
      });
      await recordAudit(tx, actor, { action: 'automations.create', targetType: 'automation', targetId: id });
    });
    return serializeAutomation(await this.#find(workspaceId, id));
  }

  async update(actor: Actor, id: string, input: z.infer<typeof automationUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'automations.write', {
      action: 'automations.update',
      targetType: 'automation',
      targetId: id,
    });
    const current = await this.#find(workspaceId, id);
    const structural =
      input.trigger !== undefined ||
      input.graph !== undefined ||
      input.entry_conditions !== undefined ||
      input.entry_mode !== undefined ||
      input.goal_event !== undefined;
    if (structural && current.status === 'active') {
      throw problems.conflict('Pause a automação para mudar o gatilho, as condições ou os passos.');
    }
    const graph = input.graph ? this.#sealGraph(input.graph, current.graph) : current.graph;
    const next = {
      trigger: input.trigger ?? current.trigger,
      entryConditions: input.entry_conditions === undefined ? current.entryConditions : input.entry_conditions,
      graph,
    };
    // Pausada, a automação continua valendo para as jornadas em curso: confere tudo de novo.
    await this.#validate(workspaceId, next, current.status === 'paused');
    await this.#deps.db.transaction(async (tx) => {
      await tx
        .update(automations)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...next,
          ...(input.entry_mode !== undefined ? { entryMode: input.entry_mode } : {}),
          ...(input.goal_event !== undefined ? { goalEvent: input.goal_event } : {}),
          updatedAt: this.#deps.clock.now(),
        })
        .where(eq(automations.id, id));
      await recordAudit(tx, actor, {
        action: 'automations.update',
        targetType: 'automation',
        targetId: id,
        details: { fields: Object.keys(input) },
      });
    });
    return serializeAutomation(await this.#find(workspaceId, id));
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'automations.write', {
      action: 'automations.delete',
      targetType: 'automation',
      targetId: id,
    });
    const current = await this.#find(workspaceId, id);
    if (current.status === 'active') throw problems.conflict('Pause a automação antes de excluir.');
    await this.#deps.db.transaction(async (tx) => {
      await tx.delete(automations).where(eq(automations.id, id));
      await recordAudit(tx, actor, { action: 'automations.delete', targetType: 'automation', targetId: id });
    });
  }

  /** Ativar (confere tudo e o limite do plano) ou pausar (as jornadas ficam onde estão). */
  async changeState(actor: Actor, id: string, input: z.infer<typeof automationStateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'automations.write', {
      action: input.status === 'active' ? 'automations.activate' : 'automations.pause',
      targetType: 'automation',
      targetId: id,
    });
    const current = await this.#find(workspaceId, id);
    if (current.status === input.status) return serializeAutomation(current);
    const now = this.#deps.clock.now();
    if (input.status === 'active') {
      await this.#validate(workspaceId, current, true);
      const settings = await this.#deps.usage.settings();
      const limit = settings?.limits.active_automations ?? null;
      if (limit !== null) {
        const [active] = await this.#deps.db
          .select({ n: count() })
          .from(automations)
          .where(eq(automations.status, 'active'));
        if ((active?.n ?? 0) >= limit) {
          throw problems.planLimit(
            'active_automations',
            `O plano permite até ${String(limit)} automações ativas ao mesmo tempo. Pause outra ou troque de plano.`,
            limit,
          );
        }
      }
    }
    const [updated] = await this.#deps.db.transaction(async (tx) => {
      const rows = await tx
        .update(automations)
        .set(
          input.status === 'active'
            ? { status: 'active', activatedAt: current.activatedAt ?? now, pausedAt: null, updatedAt: now }
            : { status: 'paused', pausedAt: now, updatedAt: now },
        )
        .where(and(eq(automations.id, id), eq(automations.status, current.status)))
        .returning();
      await recordAudit(tx, actor, {
        action: input.status === 'active' ? 'automations.activate' : 'automations.pause',
        targetType: 'automation',
        targetId: id,
      });
      return rows;
    });
    if (!updated) throw problems.conflict('A automação mudou enquanto isso. Atualize a página.');
    return serializeAutomation(updated);
  }

  // --- Jornadas e estatísticas ---------------------------------------------------------------

  async journeys(actor: Actor, id: string, query: z.infer<typeof journeyQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'automations.read');
    await this.#find(workspaceId, id);
    const rows = await this.#deps.db
      .select({ journey: journeys, email: contacts.email })
      .from(journeys)
      .innerJoin(contacts, eq(contacts.id, journeys.contactId))
      .where(
        and(
          eq(journeys.automationId, id),
          ...(query.status ? [eq(journeys.status, query.status)] : []),
          ...(query.cursor ? [lt(journeys.id, query.cursor)] : []),
        ),
      )
      .orderBy(desc(journeys.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((r) => serializeJourney(r.journey, r.email)),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.journey.id ?? null) : null,
    };
  }

  async journey(actor: Actor, journeyId: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'automations.read');
    const [row] = await this.#deps.db
      .select({ journey: journeys, email: contacts.email })
      .from(journeys)
      .innerJoin(contacts, eq(contacts.id, journeys.contactId))
      .where(and(eq(journeys.id, journeyId), eq(journeys.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Jornada não encontrada.');
    const steps = await this.#deps.db
      .select()
      .from(journeySteps)
      .where(eq(journeySteps.journeyId, journeyId))
      .orderBy(asc(journeySteps.occurredAt), asc(journeySteps.id));
    return {
      ...serializeJourney(row.journey, row.email),
      steps: steps.map((s) => ({
        node_id: s.nodeId,
        node_type: s.nodeType,
        outcome: s.outcome,
        branch: s.branch,
        detail: s.detail,
        occurred_at: s.occurredAt.toISOString(),
      })),
    };
  }

  /** Por passo: visitas, concluídos, pulados (com motivo), erros, quem está esperando ali e o caminho das ramificações. */
  async stats(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'automations.read');
    await this.#find(workspaceId, id);
    const { db } = this.#deps;
    const steps = await db.execute<{
      node_id: string;
      outcome: string;
      branch: string | null;
      reason: string | null;
      n: number;
    }>(
      sql`SELECT node_id, outcome, branch, detail->>'reason' AS reason, count(*)::int AS n FROM journey_steps WHERE automation_id = ${id}::uuid GROUP BY 1, 2, 3, 4`,
    );
    const waiting = await db.execute<{ node_id: string; n: number }>(
      sql`SELECT node_id, count(*)::int AS n FROM journeys WHERE automation_id = ${id}::uuid AND status = 'active' AND node_id IS NOT NULL GROUP BY 1`,
    );
    const totals = await db.execute<{ status: string; exit_reason: string | null; n: number }>(
      sql`SELECT status, exit_reason, count(*)::int AS n FROM journeys WHERE automation_id = ${id}::uuid GROUP BY 1, 2`,
    );
    type NodeStats = {
      visits: number;
      completed: number;
      skipped: number;
      errors: number;
      waiting: number;
      skipped_reasons: Record<string, number>;
      branches: Record<string, number>;
    };
    const nodes: Record<string, NodeStats> = {};
    const of = (nodeId: string): NodeStats =>
      (nodes[nodeId] ??= {
        visits: 0,
        completed: 0,
        skipped: 0,
        errors: 0,
        waiting: 0,
        skipped_reasons: {},
        branches: {},
      });
    for (const row of steps.rows) {
      const stats = of(row.node_id);
      stats.visits += row.n;
      if (row.outcome === 'completed') stats.completed += row.n;
      if (row.outcome === 'error') stats.errors += row.n;
      if (row.outcome === 'skipped') {
        stats.skipped += row.n;
        const reason = row.reason ?? 'outro';
        stats.skipped_reasons[reason] = (stats.skipped_reasons[reason] ?? 0) + row.n;
      }
      if (row.branch) stats.branches[row.branch] = (stats.branches[row.branch] ?? 0) + row.n;
    }
    for (const row of waiting.rows) {
      const stats = of(row.node_id);
      stats.waiting += row.n;
      stats.visits += row.n;
    }
    const sum = (status: string) => totals.rows.filter((r) => r.status === status).reduce((a, r) => a + r.n, 0);
    return {
      journeys: {
        total: totals.rows.reduce((a, r) => a + r.n, 0),
        active: sum('active'),
        completed: sum('completed'),
        exited: sum('exited'),
        failed: sum('failed'),
        goal_reached: totals.rows.filter((r) => r.exit_reason === 'goal').reduce((a, r) => a + r.n, 0),
      },
      nodes,
    };
  }

  // --- Entrada (sinais) ----------------------------------------------------------------------

  async markSegmentsDirty(executor: DbExecutor, workspaceId: string): Promise<void> {
    await this.#deps.segments.markDirty(executor, workspaceId);
  }

  /**
   * Põe os contatos nas automações ativas cujo gatilho combina, se atendem às condições de entrada.
   * "Uma vez": nunca entra de novo. "Toda vez": entra a cada ocorrência, mas não com outra jornada da
   * mesma automação ainda em curso.
   */
  async enroll(executor: DbExecutor, request: EnrollRequest): Promise<number> {
    if (request.entries.length === 0) return 0;
    const candidates = await executor
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.workspaceId, request.workspaceId),
          eq(automations.status, 'active'),
          sql`${automations.trigger}->>'kind' = ${request.kind}`,
          ...(request.automationId ? [eq(automations.id, request.automationId)] : []),
        ),
      );
    let entered = 0;
    const now = this.#deps.clock.now();
    for (const automation of candidates.filter((a) => request.matches(a.trigger))) {
      const where = automation.entryConditions
        ? await this.#deps.segments.where(request.workspaceId, automation.entryConditions)
        : sql`c.workspace_id = ${request.workspaceId}::uuid`;
      const rows = request.entries.map((entry) => ({
        id: uuidv7(),
        contact_id: entry.contactId,
        dedupe_key: automation.entryMode === 'once' ? 'once' : (entry.occurrence ?? uuidv7()),
        data: entry.data,
      }));
      const inserted = await executor.execute<{ id: string; contact_id: string }>(sql`
        INSERT INTO journeys (id, workspace_id, automation_id, contact_id, status, node_id, next_run_at, dedupe_key, trigger_data, entered_at, updated_at)
        SELECT r.id, ${request.workspaceId}::uuid, ${automation.id}::uuid, r.contact_id, 'active', ${automation.graph.start},
               ${now.toISOString()}::timestamptz, r.dedupe_key, r.data, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id uuid, contact_id uuid, dedupe_key text, data jsonb)
        JOIN contacts c ON c.id = r.contact_id
        WHERE ${where}
        ON CONFLICT DO NOTHING
        RETURNING id, contact_id`);
      if (inserted.rows.length === 0) continue;
      entered += inserted.rows.length;
      await executor.insert(contactEvents).values(
        inserted.rows.map((r) => ({
          id: uuidv7(),
          workspaceId: request.workspaceId,
          contactId: r.contact_id,
          kind: 'automation.entered',
          data: { automation_id: automation.id, automation_name: automation.name, journey_id: r.id },
          occurredAt: now,
        })),
      );
    }
    return entered;
  }

  async goalReached(executor: DbExecutor, workspaceId: string, eventName: string, contactIds: readonly string[]) {
    if (contactIds.length === 0) return;
    const now = this.#deps.clock.now();
    const finished = await executor.execute<{ id: string; contact_id: string; automation_id: string }>(sql`
      UPDATE journeys j SET status = 'completed', exit_reason = 'goal', node_id = NULL, wait_until = NULL,
             finished_at = ${now.toISOString()}::timestamptz, claimed_at = NULL, updated_at = ${now.toISOString()}::timestamptz
      FROM automations a
      WHERE a.id = j.automation_id AND a.workspace_id = ${workspaceId}::uuid AND a.goal_event = ${eventName}
        AND j.status = 'active'
        AND j.contact_id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(contactIds)}::jsonb))::uuid)
      RETURNING j.id, j.contact_id, j.automation_id`);
    if (finished.rows.length === 0) return;
    await executor.insert(contactEvents).values(
      finished.rows.map((r) => ({
        id: uuidv7(),
        workspaceId,
        contactId: r.contact_id,
        kind: 'automation.goal',
        data: { automation_id: r.automation_id, journey_id: r.id, event: eventName },
        occurredAt: now,
      })),
    );
  }

  /**
   * Gatilho por data (uma vez por dia por automação): aniversário (mesmo dia e mês) ou a data exata,
   * com deslocamento em dias. A ocorrência é o dia, então "toda vez" entra de novo no ano seguinte.
   */
  async runDateTriggers(): Promise<number> {
    const { db, clock } = this.#deps;
    const today = toCalendarDate(clock.now(), BILLING_TIME_ZONE);
    const candidates = await db
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.status, 'active'),
          sql`${automations.trigger}->>'kind' = 'date'`,
          sql`${automations.dateTriggerRunOn} IS DISTINCT FROM ${today}`,
        ),
      );
    let entered = 0;
    for (const automation of candidates) {
      const trigger = automation.trigger;
      if (trigger.kind !== 'date') continue;
      // Quem deve entrar hoje: a data do campo é hoje menos o deslocamento.
      const target = addDays(today, -trigger.offset_days);
      const key = trigger.field.startsWith('custom.') ? trigger.field.slice('custom.'.length) : null;
      const day = key
        ? sql`(CASE WHEN (c.custom->>${key}::text) ~ '^\\d{4}-\\d{2}-\\d{2}' THEN left(c.custom->>${key}::text, 10)::date END)`
        : sql`((c.created_at AT TIME ZONE ${BILLING_TIME_ZONE})::date)`;
      const match =
        trigger.mode === 'exact' ? sql`${day} = ${target}::date` : sql`to_char(${day}, 'MM-DD') = ${target.slice(5)}`;
      let cursor = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const batch = await db.execute<{ id: string }>(
          sql`SELECT c.id FROM contacts c WHERE c.workspace_id = ${automation.workspaceId}::uuid AND c.id > ${cursor}::uuid AND ${match} ORDER BY c.id LIMIT 1000`,
        );
        const last = batch.rows.at(-1);
        if (!last) break;
        cursor = last.id;
        entered += await this.enroll(db, {
          workspaceId: automation.workspaceId,
          kind: 'date',
          automationId: automation.id,
          matches: () => true,
          // A ocorrência é o dia: "toda vez" entra de novo no ano seguinte, nunca duas vezes no mesmo dia.
          entries: batch.rows.map((r) => ({ contactId: r.id, occurrence: `date:${today}`, data: { date: target } })),
        });
        if (batch.rows.length < 1000) break;
      }
      await db.update(automations).set({ dateTriggerRunOn: today }).where(eq(automations.id, automation.id));
    }
    return entered;
  }

  // --- Motor ---------------------------------------------------------------------------------

  /** Reivindica e roda as jornadas vencidas (worker e agendador). Devolve quantas rodaram. */
  async runDue(options: { limit?: number; budgetMs?: number } = {}): Promise<number> {
    const { db, clock } = this.#deps;
    const limit = options.limit ?? 200;
    const started = Date.now();
    let total = 0;
    for (;;) {
      const now = clock.now();
      const claimed = await db.execute<{ id: string }>(sql`
        WITH picked AS MATERIALIZED (
          SELECT j.id FROM journeys j JOIN automations a ON a.id = j.automation_id
          WHERE j.status = 'active' AND a.status = 'active' AND j.next_run_at <= ${now.toISOString()}::timestamptz
            AND (j.claimed_at IS NULL OR j.claimed_at < ${new Date(now.getTime() - STALE_CLAIM_MS).toISOString()}::timestamptz)
          ORDER BY j.next_run_at
          LIMIT ${limit}
          FOR UPDATE OF j SKIP LOCKED)
        UPDATE journeys SET claimed_at = ${now.toISOString()}::timestamptz FROM picked WHERE journeys.id = picked.id
        RETURNING journeys.id`);
      if (claimed.rows.length === 0) break;
      for (const row of claimed.rows) {
        await this.#run(row.id);
        total++;
      }
      if (claimed.rows.length < limit || Date.now() - started > (options.budgetMs ?? 50_000)) break;
    }
    return total;
  }

  async #run(journeyId: string): Promise<void> {
    const { db } = this.#deps;
    let [journey] = await db.select().from(journeys).where(eq(journeys.id, journeyId));
    if (journey?.status !== 'active') return;
    const automation = await db.query.automations.findFirst({ where: eq(automations.id, journey.automationId) });
    const contact = await db.query.contacts.findFirst({ where: eq(contacts.id, journey.contactId) });
    if (!automation || !contact) return;
    const nodes = new Map(automation.graph.nodes.map((n) => [n.id, n]));

    for (let step = 0; step < MAX_STEPS_PER_RUN && journey?.status === 'active'; step++) {
      if (journey.nodeId === null) {
        journey = await this.#finish(journey, null, { kind: 'end', status: 'completed', reason: 'end' });
        break;
      }
      const node = nodes.get(journey.nodeId);
      if (!node) {
        journey = await this.#finish(journey, null, { kind: 'end', status: 'exited', reason: 'step_removed' });
        break;
      }
      const context: StepContext = { journey, automation, contact, after: [] };
      let result: StepResult;
      try {
        result = await this.#execute(node, context);
      } catch (error) {
        const message = error instanceof HttpProblem ? (error.problem.detail ?? error.problem.title) : String(error);
        result = { kind: 'next', outcome: 'error', to: outputsOf(node)[0]?.[1] ?? null, detail: { error: message } };
      }
      journey = await this.#apply(journey, node, result);
      for (const task of context.after) await task().catch(() => undefined);
      if (result.kind === 'wait' || result.kind === 'retry') break;
    }
    if (journey?.status === 'active') {
      // Parou no limite de passos desta rodada: segue na próxima.
      await db.update(journeys).set({ claimedAt: null }).where(eq(journeys.id, journey.id));
    }
  }

  /** Grava o resultado do passo e move a jornada (uma transação por passo). */
  async #apply(journey: JourneyRow, node: AutomationNode, result: StepResult): Promise<JourneyRow | undefined> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    if (result.kind === 'end') return this.#finish(journey, node, result);
    return db.transaction(async (tx) => {
      if (result.kind === 'wait') {
        const [row] = await tx
          .update(journeys)
          .set({ waitUntil: result.until, nextRunAt: result.until, claimedAt: null, updatedAt: now })
          .where(eq(journeys.id, journey.id))
          .returning();
        return row;
      }
      if (result.kind === 'retry') {
        const [row] = await tx
          .update(journeys)
          .set({
            attempts: journey.attempts + 1,
            error: result.error,
            nextRunAt: result.at,
            claimedAt: null,
            updatedAt: now,
          })
          .where(eq(journeys.id, journey.id))
          .returning();
        return row;
      }
      await tx.insert(journeySteps).values({
        id: uuidv7(),
        journeyId: journey.id,
        automationId: journey.automationId,
        nodeId: node.id,
        nodeType: node.type,
        outcome: result.outcome,
        branch: result.branch ?? null,
        detail: result.detail ?? null,
        occurredAt: now,
      });
      const [row] = await tx
        .update(journeys)
        .set({
          nodeId: result.to,
          waitUntil: null,
          attempts: 0,
          error: result.outcome === 'error' ? errorText(result.detail) : null,
          nextRunAt: now,
          updatedAt: now,
        })
        .where(and(eq(journeys.id, journey.id), eq(journeys.status, 'active')))
        .returning();
      return row;
    });
  }

  async #finish(
    journey: JourneyRow,
    node: AutomationNode | null,
    result: Extract<StepResult, { kind: 'end' }>,
  ): Promise<JourneyRow | undefined> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    return db.transaction(async (tx) => {
      if (node) {
        await tx.insert(journeySteps).values({
          id: uuidv7(),
          journeyId: journey.id,
          automationId: journey.automationId,
          nodeId: node.id,
          nodeType: node.type,
          outcome: result.outcome ?? 'completed',
          branch: null,
          detail: { ...result.detail, ...(result.status !== 'completed' ? { reason: result.reason } : {}) },
          occurredAt: now,
        });
      }
      const [row] = await tx
        .update(journeys)
        .set({
          status: result.status,
          exitReason: result.reason,
          error: result.error ?? null,
          nodeId: result.status === 'completed' ? null : journey.nodeId,
          waitUntil: null,
          claimedAt: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(and(eq(journeys.id, journey.id), eq(journeys.status, 'active')))
        .returning();
      if (row) {
        await addContactEvent(tx, journey.workspaceId, journey.contactId, `automation.${result.status}`, {
          automation_id: journey.automationId,
          journey_id: journey.id,
          reason: result.reason,
          ...(result.error ? { error: result.error } : {}),
        });
      }
      return row;
    });
  }

  async #matches(context: StepContext, condition: ConditionNode): Promise<boolean> {
    const found = await this.#deps.segments.matching(
      this.#deps.db,
      context.journey.workspaceId,
      [context.contact.id],
      condition,
    );
    return found.has(context.contact.id);
  }

  async #execute(node: AutomationNode, context: StepContext): Promise<StepResult> {
    const { db, clock } = this.#deps;
    const { journey, contact } = context;
    const now = clock.now();
    switch (node.type) {
      case 'wait': {
        if (journey.waitUntil === null)
          return { kind: 'wait', until: new Date(now.getTime() + waitMilliseconds(node.config)) };
        if (journey.waitUntil.getTime() > now.getTime()) return { kind: 'wait', until: journey.waitUntil };
        return { kind: 'next', outcome: 'completed', to: node.next ?? null };
      }
      case 'condition': {
        const yes = await this.#matches(context, node.config.condition);
        return {
          kind: 'next',
          outcome: 'completed',
          branch: yes ? 'yes' : 'no',
          to: (yes ? node.yes : node.no) ?? null,
        };
      }
      case 'filter': {
        if (await this.#matches(context, node.config.condition)) {
          return { kind: 'next', outcome: 'completed', to: node.next ?? null };
        }
        return { kind: 'end', status: 'exited', reason: 'filter', outcome: 'completed', detail: { passed: false } };
      }
      case 'ab_split': {
        const totalWeight = node.config.variants.reduce((sum, v) => sum + v.weight, 0);
        let pick = Math.random() * totalWeight;
        const variant = node.config.variants.find((v) => (pick -= v.weight) < 0) ?? node.config.variants.at(-1);
        return { kind: 'next', outcome: 'completed', branch: variant?.key ?? '', to: variant?.next ?? null };
      }
      case 'list_status': {
        const [row] = await db
          .select({ status: subscriptions.status })
          .from(subscriptions)
          .where(and(eq(subscriptions.listId, node.config.list_id), eq(subscriptions.contactId, contact.id)));
        const output = !row
          ? 'none'
          : row.status === 'active'
            ? 'active'
            : row.status === 'pending'
              ? 'pending'
              : 'unsubscribed';
        return { kind: 'next', outcome: 'completed', branch: output, to: node[output] ?? null };
      }
      case 'list_add':
        return this.#listAdd(node.config.list_id, node.next ?? null, context);
      case 'list_remove': {
        const list = await this.#list(journey.workspaceId, node.config.list_id);
        if (!list)
          return { kind: 'next', outcome: 'error', to: node.next ?? null, detail: { error: 'Lista não existe mais.' } };
        const removed = await db.transaction((tx) => this.#deps.lists.removeFromAutomation(tx, list, contact));
        return removed
          ? { kind: 'next', outcome: 'completed', to: node.next ?? null }
          : { kind: 'next', outcome: 'skipped', to: node.next ?? null, detail: { reason: 'not_in_list' } };
      }
      case 'send_email':
        return this.#sendEmail(node, context);
      case 'webhook':
        return this.#webhook(node, context);
      case 'exit':
        return { kind: 'end', status: 'completed', reason: 'exit_step' };
    }
  }

  async #list(workspaceId: string, id: string) {
    const [row] = await this.#deps.db
      .select()
      .from(lists)
      .where(and(eq(lists.id, id), eq(lists.workspaceId, workspaceId)));
    return row ?? null;
  }

  async #listAdd(listId: string, next: string | null, context: StepContext): Promise<StepResult> {
    const list = await this.#list(context.journey.workspaceId, listId);
    if (!list) return { kind: 'next', outcome: 'error', to: next, detail: { error: 'Lista não existe mais.' } };
    const actor = systemActor(`automação ${context.automation.name}`, context.journey.workspaceId);
    const outcome = await this.#deps.db.transaction((tx) =>
      this.#deps.lists.addFromAutomation(tx, list, context.contact, actor),
    );
    switch (outcome.result) {
      case 'added':
        return { kind: 'next', outcome: 'completed', to: next, detail: { status: 'active' } };
      case 'already':
        return { kind: 'next', outcome: 'completed', to: next, detail: { status: 'already' } };
      case 'pending':
        context.after.push(() => this.#deps.lists.sendConfirmation(list, context.contact.email, outcome.token));
        return { kind: 'next', outcome: 'completed', to: next, detail: { status: 'pending' } };
      case 'refused':
        // Quem saiu da lista (ou deu bounce/reclamou) não volta por automação.
        return {
          kind: 'next',
          outcome: 'skipped',
          to: next,
          detail: { reason: 'unsubscribed', detail: outcome.reason },
        };
    }
  }

  async #sendEmail(node: Extract<AutomationNode, { type: 'send_email' }>, context: StepContext): Promise<StepResult> {
    const { db, suppressions, usage, templates, senders, messages, publicLists, runtime } = this.#deps;
    const { journey, contact, automation } = context;
    const next = node.next ?? null;
    const skip = (reason: string, detail: Record<string, unknown> = {}): StepResult => ({
      kind: 'next',
      outcome: 'skipped',
      to: next,
      detail: { reason, ...detail },
    });

    const suppression = await suppressions.stateFor(db, journey.workspaceId, contact.email);
    if (suppression.global) return skip('suppressed', { detail: suppression.global });
    const subs = await db
      .select({ listId: subscriptions.listId, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.contactId, contact.id));
    if (node.config.list_id) {
      if (subs.find((s) => s.listId === node.config.list_id)?.status !== 'active') return skip('not_subscribed');
    } else if (subs.length > 0 && !subs.some((s) => s.status === 'active' || s.status === 'pending')) {
      // Saiu de todas as listas: email de marketing não vai mais.
      return skip('unsubscribed');
    }
    if (!runtime.adapter) return skip('no_provider');
    const { sender, domain } = await senders.resolve(journey.workspaceId, node.config.sender_id);
    if (domain.status !== 'verified') return skip('domain_unverified', { domain: domain.domain });
    try {
      await usage.ensureEmailQuota(1);
    } catch (error) {
      if (error instanceof HttpProblem) return skip('quota');
      throw error;
    }
    const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, journey.workspaceId) });
    if (!workspace) return skip('workspace');
    const { template, version } = await templates.compiled(journey.workspaceId, node.config.template_id);

    const externalId = `journey:${journey.id}:${node.id}`;
    const existing = await messages.byExternalId(journey.workspaceId, externalId);
    if (existing) return { kind: 'next', outcome: 'completed', to: next, detail: { message_id: existing.id } };

    const messageId = uuidv7();
    const link = {
      workspaceId: journey.workspaceId,
      contactId: contact.id,
      listId: node.config.list_id ?? null,
      messageId,
    };
    const unsubscribeUrl = publicLists.unsubscribeUrl(link);
    const preferencesUrl = publicLists.preferencesUrl(link);
    let rendered;
    try {
      rendered = await renderMessage(
        {
          subject: node.config.subject && node.config.subject !== '' ? node.config.subject : version.subject,
          preheader: version.preheader,
          html: version.compiledHtml,
          text: version.compiledText,
        },
        {
          ...templateVariables(contact, contact.email, journey.triggerData, workspace.name),
          unsubscribe_url: unsubscribeUrl,
          preferences_url: preferencesUrl,
        },
      );
    } catch (error) {
      if (error instanceof TemplateError) {
        return {
          kind: 'next',
          outcome: 'error',
          to: next,
          detail: { error: `Erro no template: ${error.issues.map((i) => i.message).join('; ')}` },
        };
      }
      throw error;
    }
    const withFooter = ensureUnsubscribeFooter(rendered, { unsubscribeUrl, preferencesUrl });
    const trackingBase = workspace.trackingDomain ? `https://${workspace.trackingDomain}` : this.#deps.publicUrl;
    const { message } = await messages.enqueue({
      id: messageId,
      workspaceId: journey.workspaceId,
      stream: 'marketing',
      contactId: contact.id,
      toEmail: contact.email,
      from: { email: sender.email, name: sender.name },
      replyTo: sender.replyTo ?? null,
      subject: rendered.subject,
      html: withFooter.html,
      text: withFooter.text,
      headers: unsubscribeHeaders(unsubscribeUrl),
      metadata: { automation_id: automation.id, journey_id: journey.id, node_id: node.id },
      externalId,
      templateId: template.id,
      templateVersion: version.version,
      tracking: {
        opens: workspace.trackOpens && shouldTrack(contact.trackOpens, workspace.trackWithoutConsent),
        clicks: workspace.trackClicks && shouldTrack(contact.trackClicks, workspace.trackWithoutConsent),
        baseUrl: trackingBase,
        untracked: [unsubscribeUrl, preferencesUrl],
      },
    });
    return { kind: 'next', outcome: 'completed', to: next, detail: { message_id: message.id } };
  }

  async #webhook(node: Extract<AutomationNode, { type: 'webhook' }>, context: StepContext): Promise<StepResult> {
    const { clock, keys } = this.#deps;
    const { journey, contact, automation } = context;
    const now = clock.now();
    const body = JSON.stringify({
      type: 'automation.webhook',
      automation: { id: automation.id, name: automation.name },
      journey_id: journey.id,
      step_id: node.id,
      contact: serializeContact(contact),
      trigger: journey.triggerData,
      sent_at: now.toISOString(),
    });
    const timestamp = Math.floor(now.getTime() / 1000).toString();
    const headers: Record<string, string> = {
      ...node.config.headers,
      'content-type': 'application/json',
      'user-agent': 'ArgosMail-Webhook/1',
      'x-argos-delivery': `${journey.id}:${node.id}`,
      'x-argos-timestamp': timestamp,
    };
    if (node.config.secret_enc) {
      const secret = keys.secretBox.decrypt(node.config.secret_enc);
      headers['x-argos-signature'] = `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
    }
    try {
      const response = await postOutbound(node.config.url, body, headers, { policy: this.#deps.outbound });
      return {
        kind: 'next',
        outcome: 'completed',
        to: node.next ?? null,
        detail: { status: response.status, attempts: journey.attempts + 1 },
      };
    } catch (error) {
      const failure = error instanceof OutboundError ? error : new OutboundError(String(error), true);
      const attempts = journey.attempts + 1;
      if (failure.retryable && attempts < WEBHOOK_MAX_ATTEMPTS) {
        return {
          kind: 'retry',
          at: new Date(now.getTime() + WEBHOOK_BASE_DELAY_MS * 2 ** (attempts - 1)),
          error: failure.message,
        };
      }
      return {
        kind: 'end',
        status: 'failed',
        reason: 'webhook_failed',
        outcome: 'error',
        error: failure.message,
        detail: { error: failure.message, status: failure.status, attempts },
      };
    }
  }
}
