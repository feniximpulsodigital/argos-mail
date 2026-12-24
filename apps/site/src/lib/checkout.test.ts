import { describe, expect, it } from 'vitest';
import type { PublicPlan } from './api.ts';
import {
  buildCheckoutPayload,
  documentError,
  formatPostalCode,
  limitLabel,
  prettyDocument,
  priceLabel,
  slugProblem,
  suggestSlug,
  validateCompany,
  yearlySavingsPercent,
  type CompanyValues,
} from './checkout.ts';

const company: CompanyValues = {
  document: '11.222.333/0001-81',
  legal_name: ' Café & Cia Ltda ',
  display_name: '',
  municipal_registration: '',
  postal_code: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  complement: '',
  district: 'Bela Vista',
  city: 'São Paulo',
  state: 'SP',
  contact_name: 'Maria',
  contact_email: ' Maria@Cafe.com.br ',
  billing_email: '',
  phone: '',
};

const plan: PublicPlan = {
  id: '0190a0a0-0000-7000-8000-000000000001',
  slug: 'profissional',
  name: 'Profissional',
  description: '',
  benefits: [],
  highlighted: true,
  trial_days: 0,
  monthly_cents: 39_700,
  yearly_cents: 404_700,
  limits: {},
  features: {},
  overage: null,
};

describe('checkout do site', () => {
  it('valida CNPJ e CPF pelos dígitos verificadores', () => {
    expect(documentError('11.222.333/0001-81')).toBeUndefined();
    expect(documentError('529.982.247-25')).toBeUndefined();
    expect(documentError('11.222.333/0001-82')).toBe('Este documento não é válido. Confira os números.');
    expect(documentError('123')).toBe('Use um CNPJ (14 caracteres) ou um CPF (11 dígitos).');
    expect(documentError('  ')).toBe('Informe o CNPJ ou o CPF.');
    expect(prettyDocument('11222333000181')).toBe('11.222.333/0001-81');
    expect(prettyDocument('1122')).toBe('1122');
  });

  it('aponta os campos obrigatórios da empresa', () => {
    expect(validateCompany(company)).toEqual({});
    const errors = validateCompany({
      ...company,
      street: '',
      state: 'XX',
      contact_email: 'sem-arroba',
      billing_email: 'x',
    });
    expect(Object.keys(errors).sort()).toEqual(['billing_email', 'contact_email', 'state', 'street']);
  });

  it('formata o CEP enquanto digita', () => {
    expect(formatPostalCode('0131')).toBe('0131');
    expect(formatPostalCode('01310100999')).toBe('01310-100');
  });

  it('checa e sugere o subdomínio', () => {
    expect(slugProblem('ab')).toBe('Use pelo menos 3 caracteres.');
    expect(slugProblem('master')).toBe('Este subdomínio é reservado. Escolha outro.');
    expect(slugProblem('Café')).toBe('Use só letras minúsculas sem acento, números e hífen.');
    expect(slugProblem('cafe-e-cia')).toBeUndefined();
    expect(suggestSlug('Café & Cia Ltda')).toBe('cafe-cia');
    expect(suggestSlug('Ótica São João S/A')).toBe('otica-sao-joao');
  });

  it('mostra preço e economia do anual', () => {
    expect(priceLabel(plan, 'monthly')).toBe('R$\u00a0397,00/mês');
    expect(priceLabel(plan, 'yearly')).toBe('R$\u00a04.047,00/ano');
    expect(yearlySavingsPercent(plan)).toBe(15);
    expect(yearlySavingsPercent({ ...plan, yearly_cents: 476_400 })).toBe(0);
    expect(limitLabel(null)).toBe('Ilimitado');
    expect(limitLabel(15_000)).toBe('15.000');
  });

  it('monta o corpo do checkout sem campos opcionais vazios', () => {
    const body = buildCheckoutPayload({
      planId: plan.id,
      cycle: 'yearly',
      slug: ' Cafe-Cia ',
      company,
      acceptTerms: true,
      captchaToken: 'token',
    });
    expect(body).toEqual({
      plan_id: plan.id,
      billing_cycle: 'yearly',
      slug: 'cafe-cia',
      legal_name: 'Café & Cia Ltda',
      document: '11.222.333/0001-81',
      address: {
        postal_code: '01310100',
        street: 'Avenida Paulista',
        number: '1000',
        district: 'Bela Vista',
        city: 'São Paulo',
        state: 'SP',
      },
      contact_name: 'Maria',
      contact_email: 'maria@cafe.com.br',
      accept_terms: true,
      captcha_token: 'token',
    });
  });
});
