/**
 * Camada única de ferramentas de IA (seção 5.15, ADR-0011). Cada ferramenta é definida uma vez, com
 * schema Zod, permissão exigida e nível de risco, e é usada pelo servidor MCP e pelo assistente
 * embutido. Ela chama os mesmos services da API REST: permissão e audit log valem igualmente, e a
 * permissão é conferida no servidor a cada chamada, independentemente do que a IA "decidir".
 *
 * Ações sensíveis (enviar, ativar, excluir) nunca executam direto: a ferramenta `prepare_*` devolve
 * um resumo e um token de confirmação; só `confirm_action` (MCP) ou o botão "Confirmar" (assistente,
 * clicado por uma pessoa) executa.
 */
import { HttpProblem } from '@argos/server-kit';
import { z } from 'zod';
import { assertCan } from '../../access/audit.ts';
import type { Actor, Permission } from '../../access/permissions.ts';
import type { Services } from '../../context.ts';
import { ActionFailedError } from '../confirmations.ts';

export type ToolRisk = 'read' | 'write' | 'sensitive';
export type ToolChannel = 'mcp' | 'assistant';

export interface ToolContext {
  actor: Actor;
  services: Services;
  channel: ToolChannel;
  /** Conversa do assistente que pediu a ação (para mostrar o cartão de confirmação). */
  conversationId?: string | null;
}

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  /** Título curto em português (aparece no console e nos clientes MCP). */
  title: string;
  /** Descrição em português e inglês: o que faz, quando usar, o que devolve. */
  description: string;
  input: S;
  /** Nulo só em `confirm_action`: a permissão da ação confirmada é conferida na execução. */
  permission: Permission | null;
  risk: ToolRisk;
  /** Repetir a chamada com os mesmos dados não muda nada além da primeira vez. */
  idempotent?: boolean;
  run: (ctx: ToolContext, input: z.output<S>) => Promise<unknown>;
}

/** Ação sensível: `prepare` calcula o resumo (sem efeito); `execute` roda depois da confirmação. */
export interface SensitiveAction<S extends z.ZodType = z.ZodType> {
  action: string;
  title: string;
  description: string;
  input: S;
  permission: Permission;
  prepare: (ctx: ToolContext, input: z.output<S>) => Promise<{ summary: string; details?: Record<string, unknown> }>;
  execute: (ctx: ToolContext, input: z.output<S>) => Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(definition: ToolDefinition<S>): ToolDefinition {
  return definition;
}

export function defineAction<S extends z.ZodType>(definition: SensitiveAction<S>): SensitiveAction {
  return definition;
}

/** Resultado de uma ferramenta para o modelo: dados ou um erro legível (nunca exceção solta). */
export type ToolOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: { status: number; title: string; detail: string; required_permission?: string } };

export function toolError(error: unknown): ToolOutcome {
  if (error instanceof ActionFailedError) return toolError(error.cause);
  if (error instanceof HttpProblem) {
    const problem = error.problem;
    const required = typeof problem['required_permission'] === 'string' ? problem['required_permission'] : undefined;
    const issues = Array.isArray(problem['errors']) ? problem['errors'] : null;
    const detail = [problem.detail ?? problem.title, issues ? JSON.stringify(issues).slice(0, 2000) : null]
      .filter(Boolean)
      .join(' ');
    return {
      ok: false,
      error: {
        status: problem.status,
        title: problem.title,
        detail,
        ...(required ? { required_permission: required } : {}),
      },
    };
  }
  if (error instanceof z.ZodError) {
    const detail = error.issues
      .slice(0, 10)
      .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('; ');
    return { ok: false, error: { status: 422, title: 'Dados inválidos', detail } };
  }
  throw error;
}

/** Valida a entrada, confere a permissão e executa. Erros de usuário voltam como resultado. */
export async function runTool(tool: ToolDefinition, ctx: ToolContext, rawInput: unknown): Promise<ToolOutcome> {
  try {
    const input: unknown = tool.input.parse(rawInput ?? {});
    if (tool.permission) assertCan(ctx.actor, tool.permission);
    return { ok: true, data: await tool.run(ctx, input) };
  } catch (error) {
    return toolError(error);
  }
}

/** Anotações MCP coerentes com o nível de risco. */
export function annotationsOf(tool: ToolDefinition) {
  return {
    title: tool.title,
    readOnlyHint: tool.risk === 'read',
    destructiveHint: tool.name === 'confirm_action',
    idempotentHint: tool.risk === 'read' || tool.idempotent === true,
    openWorldHint: false,
  };
}
