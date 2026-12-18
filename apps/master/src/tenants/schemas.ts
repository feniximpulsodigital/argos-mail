import { z } from 'zod';
import { TENANT_STATUSES } from './state-machine.ts';

const UFS = [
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

const text = (max: number) => z.string().trim().min(1).max(max);
const email = z.email().transform((value) => value.trim().toLowerCase());

/** Endereço completo, exigido pela NFS-e. */
export const addressSchema = z.object({
  postal_code: z
    .string()
    .transform((value) => value.replace(/\D/g, ''))
    .pipe(z.string().length(8, 'CEP precisa ter 8 dígitos')),
  street: text(200),
  number: text(20),
  complement: z.string().trim().max(100).optional(),
  district: text(100),
  city: text(100),
  state: z.enum(UFS),
});
export type AddressInput = z.infer<typeof addressSchema>;

const reason = text(500);

export const billingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('standard') }),
  z.object({ mode: z.literal('custom_price'), custom_price_cents: z.int().min(0).max(1_000_000_000) }),
  z.object({
    mode: z.literal('discount'),
    discount: z.discriminatedUnion('kind', [
      /** Percentual em pontos-base: 1500 = 15%. */
      z.object({
        kind: z.literal('percent'),
        value: z.int().min(1).max(10_000),
        months: z.int().min(1).max(120).nullable(),
      }),
      z.object({
        kind: z.literal('fixed'),
        value: z.int().min(1).max(1_000_000_000),
        months: z.int().min(1).max(120).nullable(),
      }),
    ]),
  }),
  z.object({
    mode: z.literal('courtesy'),
    /** Sem data = cortesia sem prazo. */
    ends_at: z.iso.datetime({ offset: true }).nullable(),
    /** Ao vencer: passa ao modo padrão (gera assinatura) ou é suspenso. */
    end_action: z.enum(['convert', 'suspend']).default('suspend'),
  }),
]);
export type BillingInput = z.infer<typeof billingSchema>;

export const tenantProfileSchema = z.object({
  legal_name: text(200),
  display_name: text(120),
  document: text(30),
  municipal_registration: z.string().trim().max(30).optional(),
  address: addressSchema,
  contact_name: text(120),
  contact_email: email,
  billing_email: email,
  phone: z.string().trim().max(30).optional(),
  custom_domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'domínio inválido')
    .optional(),
});

export const createTenantSchema = tenantProfileSchema.extend({
  slug: text(32),
  plan_id: z.uuid(),
  billing_cycle: z.enum(['monthly', 'yearly']).default('monthly'),
  billing: billingSchema.default({ mode: 'standard' }),
  /** Motivo do modo de cobrança, quando não é o padrão. */
  billing_reason: z.string().trim().max(500).optional(),
});
export type CreateTenantInput = z.infer<typeof createTenantSchema>;

export const updateTenantSchema = tenantProfileSchema.partial();
export type UpdateTenantInput = z.infer<typeof updateTenantSchema>;

export const changeBillingSchema = z.object({ billing: billingSchema, reason });
export const transitionSchema = z.object({ to: z.enum(TENANT_STATUSES), reason });
export const noteSchema = z.object({ text: text(5000) });

export const listTenantsQuery = z.object({
  status: z.enum(TENANT_STATUSES).optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.uuid().optional(),
});
export type ListTenantsQuery = z.infer<typeof listTenantsQuery>;
