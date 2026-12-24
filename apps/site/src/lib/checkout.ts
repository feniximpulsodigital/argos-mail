/**
 * Regras do formulário de checkout que não dependem do navegador: validação de cada etapa e montagem
 * do corpo de `POST /public/checkout`. O master valida tudo de novo; aqui é só para orientar quem compra.
 */
import { formatDocument, validateDocument } from '@argos/shared/documents';
import { formatBRL } from '@argos/shared/money';
import { validateSlug, type SlugProblem } from '@argos/shared/slugs';
import type { BillingCycle, PublicPlan } from './api.ts';

export const UFS = [
  'AC',
  'AL',
  'AP',
  'AM',
  'BA',
  'CE',
  'DF',
  'ES',
  'GO',
  'MA',
  'MT',
  'MS',
  'MG',
  'PA',
  'PB',
  'PR',
  'PE',
  'PI',
  'RJ',
  'RN',
  'RS',
  'RO',
  'RR',
  'SC',
  'SP',
  'SE',
  'TO',
] as const;

export interface CompanyValues {
  document: string;
  legal_name: string;
  display_name: string;
  municipal_registration: string;
  postal_code: string;
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
  contact_name: string;
  contact_email: string;
  billing_email: string;
  phone: string;
}

export type FieldErrors = Partial<Record<keyof CompanyValues | 'slug' | 'accept_terms' | 'captcha', string>>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}

/** 01310100 → 01310-100 (enquanto digita). */
export function formatPostalCode(value: string): string {
  const digits = onlyDigits(value).slice(0, 8);
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
}

/** Formata o documento quando ele já está completo e válido; senão devolve o que foi digitado. */
export function prettyDocument(value: string): string {
  const result = validateDocument(value);
  return result.ok ? formatDocument(result.value) : value;
}

export function documentError(value: string): string | undefined {
  if (!value.trim()) return 'Informe o CNPJ ou o CPF.';
  const result = validateDocument(value);
  if (result.ok) return undefined;
  return result.problem === 'invalid_format'
    ? 'Use um CNPJ (14 caracteres) ou um CPF (11 dígitos).'
    : 'Este documento não é válido. Confira os números.';
}

export function validateCompany(values: CompanyValues): FieldErrors {
  const errors: FieldErrors = {};
  const docError = documentError(values.document);
  if (docError) errors.document = docError;
  if (!values.legal_name.trim()) errors.legal_name = 'Informe a razão social ou o nome completo.';
  if (onlyDigits(values.postal_code).length !== 8) errors.postal_code = 'O CEP tem 8 dígitos.';
  if (!values.street.trim()) errors.street = 'Informe o logradouro.';
  if (!values.number.trim()) errors.number = 'Informe o número (ou "s/n").';
  if (!values.district.trim()) errors.district = 'Informe o bairro.';
  if (!values.city.trim()) errors.city = 'Informe a cidade.';
  if (!(UFS as readonly string[]).includes(values.state)) errors.state = 'Escolha a UF.';
  if (!values.contact_name.trim()) errors.contact_name = 'Informe o nome do responsável.';
  if (!EMAIL.test(values.contact_email.trim())) errors.contact_email = 'Informe um email válido.';
  if (values.billing_email.trim() && !EMAIL.test(values.billing_email.trim())) {
    errors.billing_email = 'Informe um email válido ou deixe em branco.';
  }
  return errors;
}

const SLUG_HINTS: Record<SlugProblem, string> = {
  too_short: 'Use pelo menos 3 caracteres.',
  too_long: 'Use no máximo 32 caracteres.',
  invalid_characters: 'Use só letras minúsculas sem acento, números e hífen.',
  invalid_hyphens: 'O hífen não pode ficar no começo, no fim nem repetido.',
  reserved: 'Este subdomínio é reservado. Escolha outro.',
};

/** Checagem local do subdomínio, antes de perguntar ao master se está livre. */
export function slugProblem(value: string): string | undefined {
  const result = validateSlug(value.trim().toLowerCase());
  return result.ok ? undefined : SLUG_HINTS[result.problem];
}

/** Sugestão de subdomínio a partir do nome da empresa ("Café & Cia Ltda" → "cafe-cia"). */
export function suggestSlug(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(ltda|me|eireli|epp|s\/?a|ss)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return base;
}

export function priceFor(plan: PublicPlan, cycle: BillingCycle): number {
  return cycle === 'monthly' ? plan.monthly_cents : plan.yearly_cents;
}

/** "R$ 397,00/mês" ou "R$ 4.047,00/ano". */
export function priceLabel(plan: PublicPlan, cycle: BillingCycle): string {
  if (cycle === 'monthly') return `${formatBRL(plan.monthly_cents)}/mês`;
  return `${formatBRL(plan.yearly_cents)}/ano`;
}

/** Economia do anual em relação a 12 mensalidades, em pontos percentuais inteiros (0 se não houver). */
export function yearlySavingsPercent(plan: PublicPlan): number {
  const twelve = plan.monthly_cents * 12;
  if (twelve <= 0 || plan.yearly_cents >= twelve) return 0;
  return Math.round(((twelve - plan.yearly_cents) / twelve) * 100);
}

function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export interface CheckoutPayloadInput {
  planId: string;
  cycle: BillingCycle;
  slug: string;
  company: CompanyValues;
  acceptTerms: boolean;
  captchaToken: string;
}

/** Corpo de `POST /public/checkout` (campos opcionais vazios ficam de fora). */
export function buildCheckoutPayload(input: CheckoutPayloadInput) {
  const c = input.company;
  const display = optional(c.display_name);
  const municipal = optional(c.municipal_registration);
  const complement = optional(c.complement);
  const billing = optional(c.billing_email);
  const phone = optional(c.phone);
  return {
    plan_id: input.planId,
    billing_cycle: input.cycle,
    slug: input.slug.trim().toLowerCase(),
    legal_name: c.legal_name.trim(),
    ...(display ? { display_name: display } : {}),
    document: c.document.trim(),
    ...(municipal ? { municipal_registration: municipal } : {}),
    address: {
      postal_code: onlyDigits(c.postal_code),
      street: c.street.trim(),
      number: c.number.trim(),
      ...(complement ? { complement } : {}),
      district: c.district.trim(),
      city: c.city.trim(),
      state: c.state,
    },
    contact_name: c.contact_name.trim(),
    contact_email: c.contact_email.trim().toLowerCase(),
    ...(billing ? { billing_email: billing.toLowerCase() } : {}),
    ...(phone ? { phone } : {}),
    accept_terms: input.acceptTerms,
    captcha_token: input.captchaToken,
  };
}

/** Texto do limite para a tabela de planos (null = ilimitado). */
export function limitLabel(value: number | null | undefined, unit = ''): string {
  if (value === null || value === undefined) return 'Ilimitado';
  return `${value.toLocaleString('pt-BR')}${unit}`;
}
