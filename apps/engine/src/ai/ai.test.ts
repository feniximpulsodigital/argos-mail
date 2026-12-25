import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { scopesToPermissions, validRedirectUri } from './oauth.ts';
import { AnthropicProvider, supportsServerFallback } from './providers/anthropic.ts';
import { providerTool, toProviderSchema } from './providers/schema.ts';
import { toolsFor } from './tools/catalog.ts';
import { annotationsOf } from './tools/registry.ts';

describe('schema das ferramentas para os provedores', () => {
  it('tira limites que o modo estrito recusa e fecha todos os objetos', () => {
    const { schema, strict } = toProviderSchema(
      z.object({
        email: z.email(),
        name: z.string().min(1).max(10),
        tags: z.array(z.object({ key: z.string(), value: z.string().max(5) })).max(3),
        count: z.number().int().min(1).max(50).optional(),
      }),
    );
    expect(strict).toBe(true);
    const text = JSON.stringify(schema);
    for (const keyword of ['maxLength', 'minLength', 'maximum', 'minimum', 'maxItems', '$schema', 'pattern']) {
      expect(text).not.toContain(`"${keyword}"`);
    }
    expect(schema['additionalProperties']).toBe(false);
    const tags = (schema['properties'] as Record<string, { items: Record<string, unknown> }>)['tags'];
    expect(tags?.items['additionalProperties']).toBe(false);
    expect(text).toContain('"format":"email"');
  });

  it('dicionário livre desliga o modo estrito (a Claude devolveria {} em silêncio)', () => {
    expect(toProviderSchema(z.object({ data: z.record(z.string(), z.string()) })).strict).toBe(false);
  });

  it('ferramentas do assistente: estritas, exceto as de árvore recursiva (segmento e jornada)', () => {
    const tools = toolsFor('assistant').map(providerTool);
    expect(tools.length).toBeGreaterThan(20);
    expect(tools.length).toBeLessThanOrEqual(256);
    const loose = tools.filter((tool) => !tool.strict).map((tool) => tool.name);
    // Condições de segmento e grafo da jornada são recursivos: vão sem strict e o Zod valida tudo.
    expect(loose.sort()).toEqual(['count_segment', 'create_automation_draft', 'create_segment']);
    for (const tool of tools) expect(tool.schema['type']).toBe('object');
  });

  it('o assistente nunca recebe confirm_action; o MCP recebe', () => {
    expect(toolsFor('assistant').map((tool) => tool.name)).not.toContain('confirm_action');
    expect(toolsFor('mcp').map((tool) => tool.name)).toContain('confirm_action');
  });

  it('anotações MCP: leitura é readOnly; só a confirmação é destrutiva', () => {
    const tools = toolsFor('mcp');
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const search = byName.get('search_contacts');
    const confirm = byName.get('confirm_action');
    const prepare = byName.get('prepare_delete_contact');
    if (!search || !confirm || !prepare) throw new Error('ferramenta ausente');
    expect(annotationsOf(search)).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(annotationsOf(confirm)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(annotationsOf(prepare)).toMatchObject({ destructiveHint: false });
  });
});

describe('OAuth', () => {
  it('redirecionamento: https, http só em loopback, esquemas perigosos recusados', () => {
    expect(validRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(validRedirectUri('http://localhost:6274/callback')).toBe(true);
    expect(validRedirectUri('http://127.0.0.1:33418/')).toBe(true);
    expect(validRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true);
    expect(validRedirectUri('http://exemplo.com/cb')).toBe(false);
    expect(validRedirectUri('https://exemplo.com/cb#frag')).toBe(false);
    expect(validRedirectUri('javascript:alert(1)')).toBe(false);
    expect(validRedirectUri('data:text/html,x')).toBe(false);
    expect(validRedirectUri('não é url')).toBe(false);
  });

  it('escopos viram permissões conhecidas; o resto é ignorado', () => {
    expect(scopesToPermissions('contacts.read  admin lists.write contacts.read')).toEqual([
      'contacts.read',
      'lists.write',
    ]);
    expect(scopesToPermissions(undefined)).toEqual([]);
  });
});

/** Resposta SSE mínima da API de Mensagens (um bloco de texto). */
function sse(events: { type: string; [key: string]: unknown }[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_teste' },
  });
}

function textReply(model: string, stopReason: string) {
  return sse([
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 0, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Olá!' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ]);
}

describe('adaptador da Claude', () => {
  const tools = toolsFor('assistant').slice(0, 2).map(providerTool);

  async function capture(model: string, stopReason = 'end_turn') {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fakeFetch = (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
      });
      return Promise.resolve(textReply(model, stopReason));
    };
    const provider = new AnthropicProvider('sk-ant-teste', { fetch: fakeFetch });
    const result = await provider.turn({
      model,
      system: 'sistema',
      tools,
      effort: 'medium',
      history: [{ role: 'user', content: [{ type: 'text', text: 'oi' }], native: null, provider: null, model: null }],
    });
    return { requests, result };
  }

  it('monta o pedido como a skill claude-api manda (modelo atual)', async () => {
    const { requests, result } = await capture('claude-opus-5-5');
    const [request] = requests;
    expect(request?.url).toContain('/v1/messages');
    expect(request?.body).toMatchObject({
      model: 'claude-opus-5-5',
      stream: true,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      tool_choice: { type: 'auto' },
      cache_control: { type: 'ephemeral' },
      fallbacks: 'default',
    });
    expect(request?.body).not.toHaveProperty('temperature');
    expect(request?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    const sent = request?.body['tools'] as Record<string, unknown>[];
    expect(sent[0]).toMatchObject({ eager_input_streaming: true, strict: true });
    expect(result).toMatchObject({
      text: 'Olá!',
      stop: 'end',
      toolCalls: [],
      usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 80 },
    });
  });

  it('modelo antigo vai sem thinking adaptativo, effort nem fallback', async () => {
    expect(supportsServerFallback('claude-haiku-4-5')).toBe(false);
    const { requests } = await capture('claude-haiku-4-5');
    expect(requests[0]?.body).not.toHaveProperty('thinking');
    expect(requests[0]?.body).not.toHaveProperty('output_config');
    expect(requests[0]?.body).not.toHaveProperty('fallbacks');
  });

  it('recusa não executa ferramentas', async () => {
    const { result } = await capture('claude-opus-5-5', 'refusal');
    expect(result.stop).toBe('refusal');
    expect(result.toolCalls).toEqual([]);
  });
});
