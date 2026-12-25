/**
 * Adaptador da Claude (Anthropic), conforme a skill `claude-api` (seção 5.15):
 * - SDK oficial, streaming com `finalMessage()` e loop manual (há aprovação humana no meio);
 * - `thinking: {type: "adaptive"}` e `output_config.effort` explícito por tipo de tarefa;
 * - ferramentas com `strict: true` (quando o schema permite), `eager_input_streaming` e `tool_choice`
 *   `auto` (forçar `any`/`tool` dá erro nos modelos atuais); a entrada é validada de novo pelo Zod;
 * - `stop_reason` conferido antes de qualquer ferramenta: `refusal`, `max_tokens` e
 *   `schema_enforcement_failed` nunca executam chamadas;
 * - fallback do lado do servidor (`fallbacks: "default"`) nos modelos que o aceitam;
 * - cache de prompt automático, com ferramentas e prompt de sistema estáveis no início;
 * - sem prefill e sem `temperature`; o conteúdo da resposta volta sem alteração no turno seguinte
 *   (blocos de raciocínio inclusos); `usage` registrado em cada chamada.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import {
  ProviderError,
  textOf,
  type AiProvider,
  type ModelInfo,
  type StoredMessage,
  type TurnRequest,
  type TurnResult,
} from './types.ts';

const MAX_TOKENS = 16_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Modelos com fallback do lado do servidor (lista da skill `claude-api`). */
const FALLBACK_MODELS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
];

/** Modelos antigos sem pensamento adaptativo nem `effort`: a requisição vai sem os dois. */
const LEGACY_MODEL = /^claude-(3|haiku-4|sonnet-4-[0-5](\b|-)|opus-4-[0-5](\b|-)|opus-4-1)/;

export function supportsServerFallback(model: string): boolean {
  return FALLBACK_MODELS.includes(model);
}

function toMessages(history: readonly StoredMessage[]): BetaMessageParam[] {
  const messages: BetaMessageParam[] = [];
  for (const message of history) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: textOf(message.content) || '(vazio)' });
      continue;
    }
    if (message.role === 'assistant') {
      if (message.provider === 'anthropic' && Array.isArray(message.native)) {
        messages.push({ role: 'assistant', content: message.native as BetaContentBlockParam[] });
        continue;
      }
      const content: BetaContentBlockParam[] = [];
      for (const block of message.content) {
        if (block.type === 'text' && block.text) content.push({ type: 'text', text: block.text });
        if (block.type === 'tool_call') {
          content.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input as Record<string, unknown>,
          });
        }
      }
      if (content.length > 0) messages.push({ role: 'assistant', content });
      continue;
    }
    const results: BetaToolResultBlockParam[] = message.content
      .filter((block) => block.type === 'tool_result')
      .map((block) => ({
        type: 'tool_result',
        tool_use_id: block.tool_call_id,
        content: block.content,
        ...(block.is_error ? { is_error: true } : {}),
      }));
    if (results.length > 0) messages.push({ role: 'user', content: results });
  }
  return messages;
}

function mapStop(message: BetaMessage): TurnResult['stop'] | 'retry' {
  switch (message.stop_reason) {
    case 'tool_use':
      return 'tool_use';
    case 'refusal':
      return 'refusal';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'schema_enforcement_failed':
      // Resposta descartada; reenviar pode funcionar (skill: "When output doesn't match the schema").
      return 'retry';
    default:
      return 'end';
  }
}

export class AnthropicProvider implements AiProvider {
  readonly id = 'anthropic' as const;
  readonly #client: Anthropic;

  constructor(apiKey: string, options: { baseURL?: string; fetch?: typeof fetch } = {}) {
    this.#client = new Anthropic({
      apiKey,
      maxRetries: 2,
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    const tools: BetaToolUnion[] = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.schema as BetaToolUnion extends { input_schema: infer S } ? S : never,
      eager_input_streaming: true,
      ...(tool.strict ? { strict: true } : {}),
    }));
    const legacy = LEGACY_MODEL.test(request.model);
    const params = {
      model: request.model,
      max_tokens: MAX_TOKENS,
      system: request.system,
      // Cache automático: ferramentas e sistema (estáveis) ficam no prefixo cacheado.
      cache_control: { type: 'ephemeral' as const },
      tools,
      tool_choice: { type: 'auto' as const },
      messages: toMessages(request.history),
      ...(legacy ? {} : { thinking: { type: 'adaptive' as const }, output_config: { effort: request.effort } }),
      ...(supportsServerFallback(request.model) ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
    };

    let attempts = 0;
    for (;;) {
      attempts += 1;
      let message: BetaMessage;
      try {
        const stream = this.#client.beta.messages.stream(
          params,
          request.signal ? { signal: request.signal } : undefined,
        );
        message = await stream.finalMessage();
      } catch (error) {
        if (error instanceof Anthropic.APIError) throw providerError(error);
        // JSON de ferramenta ilegível ou conexão caída no meio do stream: refaz o turno.
        if (attempts < 3) continue;
        throw new ProviderError('A resposta da Claude veio incompleta. Tente de novo.');
      }
      const stop = mapStop(message);
      if (stop === 'retry') {
        if (attempts < 2) continue;
        throw new ProviderError('A Claude não conseguiu montar uma chamada de ferramenta válida. Tente de novo.');
      }
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();
      const toolCalls =
        stop === 'tool_use'
          ? message.content
              .filter((block) => block.type === 'tool_use')
              .map((block) => ({ id: block.id, name: block.name, input: block.input }))
          : [];
      return {
        text,
        toolCalls,
        stop,
        native: message.content,
        model: message.model,
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
        },
      };
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const models: ModelInfo[] = [];
      for await (const model of this.#client.models.list()) models.push({ id: model.id, name: model.display_name });
      return models;
    } catch (error) {
      if (error instanceof Anthropic.APIError) throw providerError(error);
      throw error;
    }
  }
}

function providerError(error: { status?: unknown; message: string }): ProviderError {
  if (error instanceof Anthropic.AuthenticationError) return new ProviderError('Chave da Anthropic inválida.', 422);
  if (error instanceof Anthropic.PermissionDeniedError)
    return new ProviderError('A chave da Anthropic não tem acesso a este recurso.', 422);
  if (error instanceof Anthropic.NotFoundError) return new ProviderError('Modelo não encontrado na Anthropic.', 422);
  if (error instanceof Anthropic.RateLimitError)
    return new ProviderError('Limite de uso da Anthropic atingido. Tente mais tarde.', 429);
  if (error instanceof Anthropic.BadRequestError)
    return new ProviderError(`A Anthropic recusou o pedido: ${error.message}`, 422);
  return new ProviderError(`Falha na Anthropic (${typeof error.status === 'number' ? String(error.status) : 'rede'}).`);
}
