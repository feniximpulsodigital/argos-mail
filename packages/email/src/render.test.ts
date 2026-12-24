import { describe, expect, it } from 'vitest';
import { documentToText, templateDocumentSchema } from './blocks.ts';
import { compileTemplate, renderMessage, TemplateError } from './render.ts';

const doc = templateDocumentSchema.parse({
  blocks: [
    { type: 'heading', id: 'h', text: 'Olá, {{ contact.first_name | default: "cliente" }}!' },
    { type: 'text', id: 't', html: '<p>Seu pedido <strong>{{ order.id }}</strong> saiu.</p>' },
    { type: 'button', id: 'b', text: 'Acompanhar', url: '{{ order.url }}' },
    {
      type: 'columns',
      id: 'c',
      columns: [[{ type: 'text', id: 'c1', html: '<p>A</p>' }], [{ type: 'divider', id: 'd' }]],
    },
    { type: 'footer', id: 'f', text: 'Loja Exemplo\nRua A, 1' },
  ],
});

describe('templates', () => {
  it('compila blocos em HTML responsivo, com preheader e texto puro gerado', async () => {
    const compiled = await compileTemplate({ subject: 'Pedido {{ order.id }}', preheader: 'Chegando!', document: doc });
    expect(compiled.html).toContain('<!doctype html>');
    expect(compiled.html).toContain('Chegando!');
    expect(compiled.text).toContain('Acompanhar: {{ order.url }}');
    expect(documentToText(doc)).toContain('Loja Exemplo');
  });

  it('renderiza por destinatário escapando o HTML das variáveis no corpo (não no assunto)', async () => {
    const compiled = await compileTemplate({ subject: 'Oi {{ contact.first_name }}', document: doc });
    const message = await renderMessage(compiled, {
      contact: { first_name: '<b>Ana</b>' },
      order: { id: 'A&1', url: 'https://loja.test/p/1' },
    });
    expect(message.html).toContain('Olá, &lt;b&gt;Ana&lt;/b&gt;!');
    expect(message.html).toContain('A&amp;1');
    expect(message.html).toContain('href="https://loja.test/p/1"');
    expect(message.subject).toBe('Oi <b>Ana</b>');
    expect(message.text).toContain('Acompanhar: https://loja.test/p/1');
  });

  it('Liquid com erro bloqueia: sintaxe inválida ou filtro desconhecido, com a parte indicada', async () => {
    await expect(compileTemplate({ subject: 'Oi {{ nome ', document: doc })).rejects.toBeInstanceOf(TemplateError);
    const error = await compileTemplate({
      subject: 'ok',
      mjml: '<mjml><mj-body><mj-section><mj-column><mj-text>{{ x | filtro_que_nao_existe }}</mj-text></mj-column></mj-section></mj-body></mjml>',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TemplateError);
    expect((error as TemplateError).issues[0]?.part).toBe('mjml');
  });

  it('variável ausente vira vazio (não é erro)', async () => {
    const compiled = await compileTemplate({ subject: 'Oi {{ contact.first_name }}', document: doc });
    const message = await renderMessage(compiled, {});
    expect(message.subject).toBe('Oi');
    expect(message.html).toContain('Olá, cliente!');
  });
});
