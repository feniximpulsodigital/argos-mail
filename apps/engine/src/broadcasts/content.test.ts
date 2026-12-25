import { describe, expect, it } from 'vitest';
import { addUtm, ensureUnsubscribeFooter, unsubscribeHeaders } from './content.ts';

describe('addUtm', () => {
  const utm = { source: 'argos', medium: 'email', campaign: 'natal' };

  it('acrescenta os parâmetros sem trocar os que já existem', () => {
    const html =
      '<a href="https://loja.com.br/x?a=1&amp;utm_source=site">X</a><a href=\'https://loja.com.br/y\'>Y</a><a href="mailto:a@b.c">M</a>';
    const out = addUtm(html, utm, () => false);
    expect(out).toContain(
      'href="https://loja.com.br/x?a=1&amp;utm_source=site&amp;utm_medium=email&amp;utm_campaign=natal"',
    );
    expect(out).toContain("href='https://loja.com.br/y?utm_source=argos&amp;utm_medium=email&amp;utm_campaign=natal'");
    expect(out).toContain('href="mailto:a@b.c"');
  });

  it('não mexe nos links pulados nem sem UTM configurado', () => {
    const html = '<a href="https://silo.test/p/descadastro/t">Sair</a>';
    expect(addUtm(html, utm, (url) => url.includes('/p/'))).toBe(html);
    expect(addUtm(html, {}, () => false)).toBe(html);
  });
});

describe('descadastro', () => {
  const links = {
    unsubscribeUrl: 'https://silo.test/p/descadastro/abc',
    preferencesUrl: 'https://silo.test/p/preferencias/abc',
  };

  it('põe o rodapé quando o template não tem o link', () => {
    const out = ensureUnsubscribeFooter({ html: '<html><body><p>Oi</p></body></html>', text: 'Oi' }, links);
    expect(out.html).toMatch(/Cancelar inscrição<\/a>.*<\/body>/s);
    expect(out.text).toContain(links.unsubscribeUrl);
  });

  it('não duplica quando o template já tem o link', () => {
    const rendered = { html: `<a href="${links.unsubscribeUrl}">sair</a>`, text: `sair: ${links.unsubscribeUrl}` };
    expect(ensureUnsubscribeFooter(rendered, links)).toEqual(rendered);
  });

  it('cabeçalhos de um clique (RFC 8058)', () => {
    expect(unsubscribeHeaders(links.unsubscribeUrl)).toEqual({
      'List-Unsubscribe': `<${links.unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });
});
