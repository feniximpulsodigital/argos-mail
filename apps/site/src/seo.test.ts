import { describe, expect, it } from 'vitest';
import { buildSeo } from './seo.ts';

describe('buildSeo', () => {
  it('monta título, canônica e Open Graph', () => {
    const seo = buildSeo({ title: 'Planos', description: 'Planos e preços', path: '/planos' });
    expect(seo.title).toBe('Planos | Argos Mail');
    expect(seo.canonical).toBe('https://argosmail.com.br/planos');
    expect(seo.openGraph['og:url']).toBe('https://argosmail.com.br/planos');
    expect(seo.openGraph['og:locale']).toBe('pt_BR');
  });

  it('não repete o nome do site na página inicial', () => {
    expect(buildSeo({ title: 'Argos Mail', description: 'x', path: '/' }).title).toBe('Argos Mail');
  });
});
