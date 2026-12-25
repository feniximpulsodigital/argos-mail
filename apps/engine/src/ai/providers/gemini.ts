/**
 * Adaptador do Gemini pelo SDK `@google/genai`, na Interactions API (a recomendada para código
 * novo). Histórico mantido por nós (`store: false`): os passos devolvidos pelo modelo voltam sem
 * alteração no turno seguinte, como pede a documentação quando há raciocínio ou ferramentas.
 */
import { GoogleGenAI } from '@google/genai';
import {
  ProviderError,
  textOf,
  type AiProvider,
  type ModelInfo,
  type StoredMessage,
  type TurnRequest,
  type TurnResult,
} from './types.ts';

type Step = Record<string, unknown> & { type: string };

function toSteps(history: readonly StoredMessage[]): Step[] {
  const steps: Step[] = [];
  for (const message of history) {
    if (message.role === 'user') {
      steps.push({ type: 'user_input', content: [{ type: 'text', text: textOf(message.content) || '(vazio)' }] });
    } else if (message.role === 'assistant') {
      if (message.provider === 'gemini' && Array.isArray(message.native)) {
        steps.push(...(message.native as Step[]));
        continue;
      }
      const text = textOf(message.content);
      if (text) steps.push({ type: 'model_output', content: [{ type: 'text', text }] });
      for (const block of message.content) {
        if (block.type === 'tool_call') {
          steps.push({ type: 'function_call', id: block.id, name: block.name, arguments: block.input });
        }
      }
    } else {
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          steps.push({
            type: 'function_result',
            call_id: block.tool_call_id,
            name: block.name,
            result: block.content,
            ...(block.is_error ? { is_error: true } : {}),
          });
        }
      }
    }
  }
  return steps;
}

function failure(error: unknown): ProviderError {
  const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 0;
  if (status === 401 || status === 403) return new ProviderError('Chave do Gemini inválida ou sem acesso.', 422);
  if (status === 404) return new ProviderError('Modelo não encontrado no Gemini.', 422);
  if (status === 429) return new ProviderError('Limite de uso do Gemini atingido. Tente mais tarde.', 429);
  if (status === 400) return new ProviderError('O Gemini recusou o pedido.', 422);
  return new ProviderError(`Falha ao falar com o Gemini${status ? ` (${String(status)})` : ''}.`);
}

export class GeminiProvider implements AiProvider {
  readonly id = 'gemini' as const;
  readonly #client: GoogleGenAI;

  constructor(apiKey: string) {
    this.#client = new GoogleGenAI({ apiKey });
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    let interaction: Awaited<ReturnType<GoogleGenAI['interactions']['create']>>;
    try {
      interaction = await this.#client.interactions.create({
        model: request.model,
        system_instruction: request.system,
        input: toSteps(request.history) as never,
        tools: request.tools.map((tool) => ({
          type: 'function' as const,
          name: tool.name,
          description: tool.description,
          parameters: tool.schema,
        })),
        store: false,
      });
    } catch (error) {
      throw failure(error);
    }
    const steps = interaction.steps as unknown as Step[];
    const toolCalls = steps
      .filter((step) => step.type === 'function_call')
      .map((step) => ({ id: String(step['id']), name: String(step['name']), input: step['arguments'] }));
    const usage = interaction.usage;
    const incomplete = interaction.status === 'incomplete';
    return {
      text: (interaction.output_text ?? '').trim(),
      toolCalls: incomplete ? [] : toolCalls,
      stop: incomplete ? 'max_tokens' : toolCalls.length > 0 ? 'tool_use' : 'end',
      native: steps,
      model: request.model,
      usage: {
        inputTokens: usage?.total_input_tokens ?? 0,
        outputTokens: usage?.total_output_tokens ?? 0,
        cacheReadTokens: usage?.total_cached_tokens ?? 0,
        cacheWriteTokens: 0,
      },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const pager = await this.#client.models.list();
      const models: ModelInfo[] = [];
      for await (const model of pager) {
        if (!model.name) continue;
        if (model.supportedActions && !model.supportedActions.includes('generateContent')) continue;
        const id = model.name.replace(/^models\//, '');
        models.push({ id, name: model.displayName ?? id });
      }
      return models;
    } catch (error) {
      throw failure(error);
    }
  }
}
