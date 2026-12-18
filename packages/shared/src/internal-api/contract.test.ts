import { describe, expect, it } from 'vitest';
import {
  bootstrapBodySchema,
  engineInternalRoutes,
  healthResponseSchema,
  limitsBodySchema,
  supportSessionBodySchema,
  usageQuerySchema,
  type LimitsBody,
} from './contract.ts';

const essentialPlan: LimitsBody = {
  plan: { id: '0193f1a2-7c00-7000-8000-000000000001', name: 'Essencial' },
  limits: {
    contacts: 3_000,
    emails_per_month: 30_000,
    workspaces: 1,
    members: 2,
    active_automations: 3,
    sending_domains: 1,
    webhook_endpoints: 1,
    message_retention_days: 30,
    file_storage_mb: 1_024,
  },
  features: {
    ab_testing: false,
    custom_console_domain: false,
    white_label: false,
    priority_support: false,
    powered_by_badge: true,
    ai_enabled: true,
  },
  overage_enabled: true,
  sending_rate_per_second: 5,
};

describe('contrato da API interna', () => {
  it('valida os limites de um plano (null = ilimitado)', () => {
    expect(limitsBodySchema.parse(essentialPlan)).toEqual(essentialPlan);
    const unlimited = { ...essentialPlan, limits: { ...essentialPlan.limits, members: null } };
    expect(limitsBodySchema.safeParse(unlimited).success).toBe(true);
    const negative = { ...essentialPlan, limits: { ...essentialPlan.limits, contacts: -1 } };
    expect(limitsBodySchema.safeParse(negative).success).toBe(false);
  });

  it('valida a resposta de saúde', () => {
    const health = {
      status: 'ok',
      version: '0.1.0',
      internal_api_version: '1',
      uptime_seconds: 42,
      checked_at: '2026-12-18T12:00:00.000Z',
      database: { ok: true, latency_ms: 1.2, size_bytes: 8_000_000 },
      queues: [],
      failed_jobs_24h: 0,
      suspended: false,
    };
    expect(healthResponseSchema.parse(health)).toEqual(health);
  });

  it('recusa intervalo de uso invertido', () => {
    expect(usageQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-31' }).success).toBe(true);
    expect(usageQuerySchema.safeParse({ from: '2026-12-31', to: '2026-12-01' }).success).toBe(false);
  });

  it('limita a sessão de suporte a 15 minutos e usa 15 como padrão', () => {
    const operator = { id: '0193f1a2-7c00-7000-8000-000000000002', name: 'Suporte', email: 'suporte@example.com' };
    expect(supportSessionBodySchema.parse({ operator, reason: 'chamado 42' }).ttl_seconds).toBe(900);
    expect(supportSessionBodySchema.safeParse({ operator, reason: 'x', ttl_seconds: 901 }).success).toBe(false);
  });

  it('exige slug válido no bootstrap', () => {
    const body = {
      tenant: { id: '0193f1a2-7c00-7000-8000-000000000003', slug: 'vanessazuhl', display_name: 'Vanessa Zuhl' },
      owner: { email: 'contato@example.com', name: 'Vanessa' },
      settings: essentialPlan,
    };
    expect(bootstrapBodySchema.safeParse(body).success).toBe(true);
    expect(bootstrapBodySchema.safeParse({ ...body, tenant: { ...body.tenant, slug: 'Loja!' } }).success).toBe(false);
  });

  it('mantém todas as rotas do engine sob /internal', () => {
    for (const route of Object.values(engineInternalRoutes)) {
      expect(route.path.startsWith('/internal/')).toBe(true);
    }
  });
});
