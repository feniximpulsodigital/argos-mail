import { planFeaturesSchema, planLimitsSchema } from '@argos/shared/internal-api';
import { z } from 'zod';

const cents = z.int().nonnegative().max(1_000_000_000);
const serviceResources = z.object({
  cpu: z.number().positive().max(64),
  memory_mb: z.int().min(128).max(262_144),
});

export const planInputSchema = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(40),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(1000).default(''),
  benefits: z.array(z.string().trim().min(1).max(200)).max(30).default([]),
  visibility: z.enum(['public', 'private']).default('public'),
  highlighted: z.boolean().default(false),
  trial_days: z.int().min(0).max(90).default(0),
  limits: planLimitsSchema,
  features: planFeaturesSchema,
  overage: z.object({
    enabled: z.boolean(),
    per_thousand_emails_cents: cents,
    per_thousand_contacts_cents: cents,
  }),
  resources: z.object({ engine: serviceResources, database: serviceResources }),
  sending_rate_per_second: z.int().min(1).max(500),
});
export type PlanInput = z.infer<typeof planInputSchema>;

export const priceInputSchema = z.object({ monthly_cents: cents, yearly_cents: cents });
export type PriceInput = z.infer<typeof priceInputSchema>;

export const createPlanSchema = planInputSchema.extend(priceInputSchema.shape);
export type CreatePlanInput = z.infer<typeof createPlanSchema>;

/** Edição sem preço: preço muda só por nova versão (`PUT /api/plans/:id/price`). */
export const updatePlanSchema = planInputSchema.partial();
export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;

export const reorderSchema = z.object({ plan_ids: z.array(z.uuid()).min(1).max(200) });
