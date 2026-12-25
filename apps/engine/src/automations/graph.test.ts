import { describe, expect, it } from 'vitest';
import { graphSchema, publicGraph, validateGraph } from './graph.ts';

const LIST = '0190a000-0000-7000-8000-000000000001';

describe('grafo da automação', () => {
  it('aceita um fluxo com espera, ramificação e webhook', () => {
    const graph = graphSchema.parse({
      start: 'espera',
      nodes: [
        { id: 'espera', type: 'wait', config: { amount: 2, unit: 'days' }, next: 'plano' },
        {
          id: 'plano',
          type: 'condition',
          config: { condition: { type: 'field', field: 'custom.plano', operator: 'equals', value: 'pro' } },
          yes: 'avisa',
          no: 'lista',
        },
        {
          id: 'avisa',
          type: 'webhook',
          config: { url: 'https://hooks.exemplo.com.br/x', secret: 'segredo-com-16-caracteres' },
        },
        { id: 'lista', type: 'list_add', config: { list_id: LIST } },
      ],
    });
    expect(validateGraph(graph)).toEqual([]);
  });

  it('recusa destino inexistente, ciclo e passo solto', () => {
    const missing = graphSchema.parse({
      start: 'a',
      nodes: [{ id: 'a', type: 'wait', config: { amount: 1, unit: 'hours' }, next: 'nao-existe' }],
    });
    expect(validateGraph(missing)[0]).toMatch(/não existe/);
    const cycle = graphSchema.parse({
      start: 'a',
      nodes: [
        { id: 'a', type: 'wait', config: { amount: 1, unit: 'hours' }, next: 'b' },
        { id: 'b', type: 'wait', config: { amount: 1, unit: 'hours' }, next: 'a' },
      ],
    });
    expect(validateGraph(cycle)[0]).toMatch(/ciclo/);
    const loose = graphSchema.parse({
      start: 'a',
      nodes: [
        { id: 'a', type: 'exit' },
        { id: 'b', type: 'exit' },
      ],
    });
    expect(validateGraph(loose)[0]).toMatch(/sem ligação/);
  });

  it('nunca devolve o segredo do webhook', () => {
    const graph = graphSchema.parse({
      start: 'w',
      nodes: [{ id: 'w', type: 'webhook', config: { url: 'https://x.exemplo.com.br/', secret_enc: 'cifrado' } }],
    });
    const shown = JSON.stringify(publicGraph(graph));
    expect(shown).not.toContain('cifrado');
    expect(shown).toContain('"has_secret":true');
  });
});
