/**
 * Adaptadores da OpenAI. GPT pela Responses API (a API principal do SDK `openai`), com o histórico
 * mantido por nós (`store: false`) e os itens da resposta reenviados pelo helper do SDK. Provedores
 * compatíveis com OpenAI (OpenRouter, Groq, DeepSeek, Azure, Ollama) pela Chat Completions, o
 * denominador comum deles, numa URL base informada pelo cliente e protegida contra SSRF.
 */
import OpenAI from 'openai';
import { toResponseInputItems } from 'openai/lib/responses/ResponseInputItems';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { Response as OpenAIResponse, ResponseInputItem } from 'openai/resources/responses/responses';
import {
  ProviderError,
  textOf,
  type AiProvider,
  type AiProviderId,
  type ModelInfo,
  type StoredMessage,
  type TurnRequest,
  type TurnResult,
} from './types.ts';

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { __invalid_json: raw };
  }
}

function providerError(error: unknown, label: string): ProviderError {
  if (error instanceof OpenAI.AuthenticationError) return new ProviderError(`Chave de ${label} inválida.`, 422);
  if (error instanceof OpenAI.PermissionDeniedError)
    return new ProviderError(`A chave de ${label} não tem acesso a este recurso.`, 422);
  if (error instanceof OpenAI.NotFoundError) return new ProviderError(`Modelo não encontrado em ${label}.`, 422);
  if (error instanceof OpenAI.RateLimitError)
    return new ProviderError(`Limite de uso de ${label} atingido. Tente mais tarde.`, 429);
  if (error instanceof OpenAI.BadRequestError)
    return new ProviderError(`${label} recusou o pedido: ${error.message}`, 422);
  if (error instanceof OpenAI.APIError)
    return new ProviderError(`Falha em ${label} (${String(error.status ?? 'rede')}).`);
  if (error instanceof Error) return new ProviderError(`Falha ao falar com ${label}: ${error.message}`);
  return new ProviderError(`Falha ao falar com ${label}.`);
}

// ---------------------------------------------------------------------------------------------
// GPT (Responses API)

function toResponseInput(history: readonly StoredMessage[]): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];
  for (const message of history) {
    if (message.role === 'user') {
      items.push({ role: 'user', content: textOf(message.content) || '(vazio)' });
    } else if (message.role === 'assistant') {
      if (message.provider === 'openai' && Array.isArray(message.native)) {
        items.push(...toResponseInputItems(message.native as Iterable<never>));
        continue;
      }
      const text = textOf(message.content);
      if (text) items.push({ role: 'assistant', content: text });
      for (const block of message.content) {
        if (block.type === 'tool_call') {
          items.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input),
          });
        }
      }
    } else {
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          items.push({ type: 'function_call_output', call_id: block.tool_call_id, output: block.content });
        }
      }
    }
  }
  return items;
}

export class OpenAIProvider implements AiProvider {
  readonly id = 'openai' as const;
  readonly #client: OpenAI;

  constructor(apiKey: string, options: { baseURL?: string; fetch?: typeof fetch } = {}) {
    this.#client = new OpenAI({
      apiKey,
      maxRetries: 2,
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    let response: OpenAIResponse;
    try {
      response = await this.#client.responses.create(
        {
          model: request.model,
          instructions: request.system,
          input: toResponseInput(request.history),
          tools: request.tools.map((tool) => ({
            type: 'function' as const,
            name: tool.name,
            description: tool.description,
            parameters: tool.schema,
            // O modo estrito da OpenAI exige todos os campos obrigatórios; a validação fica no Zod.
            strict: false,
          })),
          tool_choice: 'auto',
          store: false,
          include: ['reasoning.encrypted_content'],
        },
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (error) {
      throw providerError(error, 'OpenAI');
    }
    const toolCalls = response.output
      .filter((item) => item.type === 'function_call')
      .map((item) => ({ id: item.call_id, name: item.name, input: parseArguments(item.arguments) }));
    const refused = response.output.some(
      (item) => item.type === 'message' && item.content.some((part) => part.type === 'refusal'),
    );
    const truncated = response.status === 'incomplete';
    return {
      text: response.output_text.trim(),
      toolCalls: refused || truncated ? [] : toolCalls,
      stop: refused ? 'refusal' : truncated ? 'max_tokens' : toolCalls.length > 0 ? 'tool_use' : 'end',
      native: response.output,
      model: response.model,
      usage: {
        inputTokens: response.usage?.input_tokens ?? 0,
        outputTokens: response.usage?.output_tokens ?? 0,
        cacheReadTokens: response.usage?.input_tokens_details.cached_tokens ?? 0,
        cacheWriteTokens: 0,
      },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return listOpenAIModels(this.#client, 'OpenAI');
  }
}

async function listOpenAIModels(client: OpenAI, label: string): Promise<ModelInfo[]> {
  try {
    const models: ModelInfo[] = [];
    for await (const model of client.models.list()) models.push({ id: model.id, name: model.id });
    return models.sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    throw providerError(error, label);
  }
}

// ---------------------------------------------------------------------------------------------
// Compatíveis com OpenAI (Chat Completions)

function toChatMessages(system: string, history: readonly StoredMessage[]): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: system }];
  for (const message of history) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: textOf(message.content) || '(vazio)' });
    } else if (message.role === 'assistant') {
      const calls = message.content.filter((block) => block.type === 'tool_call');
      messages.push({
        role: 'assistant',
        content: textOf(message.content) || null,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((block) => ({
                id: block.id,
                type: 'function' as const,
                function: { name: block.name, arguments: JSON.stringify(block.input) },
              })),
            }
          : {}),
      });
    } else {
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: block.tool_call_id, content: block.content });
        }
      }
    }
  }
  return messages;
}

export class OpenAICompatibleProvider implements AiProvider {
  readonly id: AiProviderId = 'openai_compatible';
  readonly #client: OpenAI;

  constructor(apiKey: string, options: { baseURL: string; fetch?: typeof fetch }) {
    this.#client = new OpenAI({
      apiKey: apiKey || 'sem-chave',
      baseURL: options.baseURL,
      maxRetries: 1,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    const tools: ChatCompletionTool[] = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.schema },
    }));
    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await this.#client.chat.completions.create(
        { model: request.model, messages: toChatMessages(request.system, request.history), tools, tool_choice: 'auto' },
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (error) {
      throw providerError(error, 'o provedor');
    }
    const choice = completion.choices[0];
    if (!choice) throw new ProviderError('O provedor não devolveu resposta.');
    const toolCalls = (choice.message.tool_calls ?? [])
      .filter((call) => call.type === 'function')
      .map((call) => ({ id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) }));
    const stop: TurnResult['stop'] =
      choice.finish_reason === 'content_filter'
        ? 'refusal'
        : choice.finish_reason === 'length'
          ? 'max_tokens'
          : toolCalls.length > 0
            ? 'tool_use'
            : 'end';
    return {
      text: (choice.message.content ?? '').trim(),
      toolCalls: stop === 'tool_use' ? toolCalls : [],
      stop,
      native: choice.message,
      model: completion.model,
      usage: {
        inputTokens: completion.usage?.prompt_tokens ?? 0,
        outputTokens: completion.usage?.completion_tokens ?? 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return listOpenAIModels(this.#client, 'o provedor');
  }
}
