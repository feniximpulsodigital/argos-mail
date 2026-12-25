/**
 * Confirmação em duas etapas das ações sensíveis da IA (seção 5.15). `prepare_*` grava a ação com
 * os dados já validados e devolve um token aleatório de uso único, válido por 10 minutos. O token só
 * vale para aquela ação, para quem a preparou e pelo mesmo canal; só o hash fica no banco.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, HttpProblem, problems } from '@argos/server-kit';
import { and, asc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { assertCan, recordAudit } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { aiConfirmations } from '../db/schema.ts';
import type { SensitiveAction, ToolContext } from './tools/registry.ts';

export const CONFIRMATION_TTL_MS = 10 * 60_000;
export const CONFIRMATION_PREFIX = 'cfm_';

export interface PreparedAction {
  id: string;
  action: string;
  summary: string;
  details: Record<string, unknown>;
  confirmation_token: string;
  expires_at: string;
}

/** Quem preparou: usuário (sessão ou OAuth) ou chave de API. Visitante e sistema não usam a IA. */
export function actorIdentity(actor: Actor): { kind: 'user' | 'api_key'; id: string; workspaceId: string } {
  if (actor.kind === 'user' && actor.workspaceId)
    return { kind: 'user', id: actor.userId, workspaceId: actor.workspaceId };
  if (actor.kind === 'api_key') return { kind: 'api_key', id: actor.keyId, workspaceId: actor.workspaceId };
  throw problems.forbidden('ai', 'Esta credencial não pode usar as ferramentas de IA.');
}

/**
 * A confirmação foi aceita (token consumido), mas a ação falhou ao executar. Diferente dos erros
 * de validação do token, que não consomem nada; `cause` traz o erro original.
 */
export class ActionFailedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'A ação falhou.', { cause });
    this.name = 'ActionFailedError';
  }
}

export class ConfirmationsService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async create(
    ctx: ToolContext,
    action: SensitiveAction,
    input: Record<string, unknown>,
    prepared: { summary: string; details?: Record<string, unknown> },
  ): Promise<PreparedAction> {
    const who = actorIdentity(ctx.actor);
    const token = `${CONFIRMATION_PREFIX}${generateToken(32)}`;
    const id = uuidv7();
    const expiresAt = new Date(this.#clock.now().getTime() + CONFIRMATION_TTL_MS);
    await this.#db.insert(aiConfirmations).values({
      id,
      workspaceId: who.workspaceId,
      action: action.action,
      input,
      summary: prepared.summary,
      tokenHash: hashToken(token),
      actorKind: who.kind,
      actorId: who.id,
      channel: ctx.channel,
      conversationId: ctx.conversationId ?? null,
      expiresAt,
      createdAt: this.#clock.now(),
    });
    await recordAudit(this.#db, ctx.actor, {
      action: 'ai.action_prepared',
      targetType: 'ai_confirmation',
      targetId: id,
      details: { action: action.action, summary: prepared.summary },
    });
    return {
      id,
      action: action.action,
      summary: prepared.summary,
      details: prepared.details ?? {},
      confirmation_token: token,
      expires_at: expiresAt.toISOString(),
    };
  }

  /**
   * Executa a ação de um token. Falha (sem consumir o token) se ele for de outra pessoa, de outro
   * canal ou de outra ação; falha se já foi usado ou expirou. Depois de conferido, o token é
   * consumido antes da execução: nunca vale duas vezes, mesmo se a ação der erro.
   */
  async confirm(
    ctx: ToolContext,
    actions: ReadonlyMap<string, SensitiveAction>,
    token: string,
    expectedAction: string | null,
  ): Promise<{ action: string; summary: string; result: unknown }> {
    return this.#confirm(ctx, actions, eq(aiConfirmations.tokenHash, hashToken(token)), expectedAction);
  }

  /**
   * Botão "Confirmar" do assistente: a pessoa logada (sessão + CSRF) confirma pelo id do cartão. O
   * modelo nunca recebe o token nem tem ferramenta de confirmação; só um clique humano executa.
   */
  async confirmById(
    ctx: ToolContext,
    actions: ReadonlyMap<string, SensitiveAction>,
    id: string,
  ): Promise<{ action: string; summary: string; result: unknown }> {
    return this.#confirm(ctx, actions, eq(aiConfirmations.id, id), null);
  }

  async #confirm(
    ctx: ToolContext,
    actions: ReadonlyMap<string, SensitiveAction>,
    lookup: SQL,
    expectedAction: string | null,
  ): Promise<{ action: string; summary: string; result: unknown }> {
    const who = actorIdentity(ctx.actor);
    const now = this.#clock.now();
    const claimed = await this.#db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(aiConfirmations)
        .where(and(lookup, eq(aiConfirmations.workspaceId, who.workspaceId)))
        .for('update');
      if (!row) throw problems.notFound('Token de confirmação inválido.');
      if (row.actorKind !== who.kind || row.actorId !== who.id) {
        throw problems.forbidden('ai.confirm', 'Este token foi gerado por outra pessoa ou credencial.');
      }
      if (row.channel !== ctx.channel) {
        throw problems.forbidden('ai.confirm', 'Este token não vale por este canal.');
      }
      if (expectedAction !== null && row.action !== expectedAction) {
        throw problems.unprocessable(`Este token é da ação "${row.action}", não de "${expectedAction}".`);
      }
      if (row.usedAt) throw problems.conflict('Este token de confirmação já foi usado.');
      if (row.expiresAt.getTime() <= now.getTime()) {
        throw problems.conflict('O token de confirmação expirou. Prepare a ação de novo.');
      }
      const updated = await tx
        .update(aiConfirmations)
        .set({ usedAt: now })
        .where(and(eq(aiConfirmations.id, row.id), isNull(aiConfirmations.usedAt)))
        .returning({ id: aiConfirmations.id });
      if (updated.length === 0) throw problems.conflict('Este token de confirmação já foi usado.');
      return row;
    });

    const action = actions.get(claimed.action);
    if (!action) throw problems.notFound('Ação desconhecida.');
    await recordAudit(this.#db, ctx.actor, {
      action: 'ai.action_confirmed',
      targetType: 'ai_confirmation',
      targetId: claimed.id,
      details: { action: claimed.action },
    });
    let result: unknown;
    try {
      assertCan(ctx.actor, action.permission);
      result = await action.execute(ctx, action.input.parse(claimed.input));
    } catch (error) {
      const detail = error instanceof HttpProblem ? (error.problem.detail ?? error.problem.title) : 'erro inesperado';
      await this.#store(claimed.id, { ok: false, error: detail });
      throw new ActionFailedError(error);
    }
    await this.#store(claimed.id, { ok: true });
    return { action: claimed.action, summary: claimed.summary, result };
  }

  async #store(id: string, result: Record<string, unknown>): Promise<void> {
    await this.#db.update(aiConfirmations).set({ result }).where(eq(aiConfirmations.id, id));
  }

  /** Estado de uma confirmação para o cartão do assistente (sem o token). */
  async status(workspaceId: string, ids: readonly string[]) {
    if (ids.length === 0) return [];
    return this.#db
      .select({
        id: aiConfirmations.id,
        action: aiConfirmations.action,
        summary: aiConfirmations.summary,
        usedAt: aiConfirmations.usedAt,
        expiresAt: aiConfirmations.expiresAt,
        result: aiConfirmations.result,
      })
      .from(aiConfirmations)
      .where(and(eq(aiConfirmations.workspaceId, workspaceId), inArray(aiConfirmations.id, [...ids])))
      .orderBy(asc(aiConfirmations.id));
  }
}
