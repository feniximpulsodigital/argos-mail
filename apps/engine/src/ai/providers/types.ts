/**
 * Adaptador comum dos provedores do assistente (seção 5.15 B). O loop de ferramentas é nosso e
 * agnóstico de provedor; cada adaptador traduz o histórico neutro para o formato do provedor e
 * devolve a resposta em blocos neutros, junto com a resposta original (`native`) para reenviar
 * sem alteração no turno seguinte.
 */
import { AI_PROVIDER_IDS, type AiProviderId } from '@argos/shared/internal-api';
import { z } from 'zod';

/** Os mesmos identificadores do catálogo que o master envia (contrato da API interna). */
export const AI_PROVIDERS = AI_PROVIDER_IDS;
export type { AiProviderId };
export const aiProviderSchema = z.enum(AI_PROVIDERS);

export type NeutralBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_call_id: string; name: string; content: string; is_error: boolean }
  | { type: 'confirmation'; confirmation_id: string; action: string; summary: string; expires_at: string }
  | { type: 'notice'; kind: 'refusal' | 'truncated' | 'error' | 'limit'; text: string };

export interface StoredMessage {
  role: 'user' | 'assistant' | 'tool';
  content: NeutralBlock[];
  /** Resposta do provedor como veio (só em mensagens do assistente). */
  native: unknown;
  provider: AiProviderId | null;
  model: string | null;
}

export interface ProviderTool {
  name: string;
  description: string;
  /** JSON Schema da entrada (já sem palavras-chave que os provedores recusam). */
  schema: Record<string, unknown>;
  /** Schema compatível com o modo estrito da Claude (sem recursão nem dicionários livres). */
  strict: boolean;
}

export type Effort = 'low' | 'medium' | 'high';

export interface TurnRequest {
  model: string;
  system: string;
  history: StoredMessage[];
  tools: ProviderTool[];
  effort: Effort;
  signal?: AbortSignal;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TurnResult {
  text: string;
  toolCalls: { id: string; name: string; input: unknown }[];
  stop: 'end' | 'tool_use' | 'refusal' | 'max_tokens';
  native: unknown;
  usage: TurnUsage;
  /** Modelo que respondeu (pode ser o de fallback, na Claude). */
  model: string;
}

export interface ModelInfo {
  id: string;
  name: string;
}

export interface AiProvider {
  readonly id: AiProviderId;
  turn(request: TurnRequest): Promise<TurnResult>;
  listModels(): Promise<ModelInfo[]>;
}

/** Erro do provedor mostrado ao usuário (chave inválida, limite de uso, modelo inexistente). */
export class ProviderError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export const EMPTY_USAGE: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Texto das mensagens anteriores do assistente quando o provedor mudou no meio da conversa. */
export function textOf(blocks: readonly NeutralBlock[]): string {
  return blocks
    .filter((block): block is Extract<NeutralBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}
