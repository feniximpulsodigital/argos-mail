/**
 * Contrato da API interna master ↔ engine (seção 6 da especificação, ADR-0005).
 *
 * Os dois lados usam estes schemas: o engine para validar o que recebe e o master para validar
 * as respostas. Mudanças incompatíveis exigem uma nova `INTERNAL_API_VERSION`, e os dois lados
 * precisam aceitar a versão anterior durante uma onda de atualização.
 */
import { z } from 'zod';

export const INTERNAL_API_VERSION = '1';

// ---------------------------------------------------------------------------------------------
// Tipos básicos

const calendarDate = z.iso.date();
const instant = z.iso.datetime({ offset: true });
const count = z.int().nonnegative();
/** `null` significa "ilimitado". */
const limit = z.int().nonnegative().nullable();
const slug = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/);

/** Erro no formato RFC 9457 (application/problem+json). */
export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
});
export type Problem = z.infer<typeof problemSchema>;

// ---------------------------------------------------------------------------------------------
// GET /internal/health

export const queueHealthSchema = z.object({
  name: z.string(),
  pending: count,
  active: count,
  failed: count,
});

export const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  version: z.string(),
  internal_api_version: z.string(),
  uptime_seconds: count,
  checked_at: instant,
  database: z.object({
    ok: z.boolean(),
    latency_ms: z.number().nonnegative().nullable(),
    size_bytes: count.nullable(),
  }),
  queues: z.array(queueHealthSchema),
  failed_jobs_24h: count,
  suspended: z.boolean(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

// ---------------------------------------------------------------------------------------------
// GET /internal/usage?from&to

export const usageQuerySchema = z
  .object({ from: calendarDate, to: calendarDate })
  .refine((q) => q.from <= q.to, { error: '`from` precisa ser anterior ou igual a `to`' });
export type UsageQuery = z.infer<typeof usageQuerySchema>;

export const dailyUsageSchema = z.object({
  date: calendarDate,
  emails_sent: count,
  contacts_total: count,
  bounces: count,
  complaints: count,
  workspaces: count,
  members: count,
  ai_assistant_requests: count,
  mcp_tool_calls: count,
});
export type DailyUsage = z.infer<typeof dailyUsageSchema>;

export const usageResponseSchema = z.object({ days: z.array(dailyUsageSchema) });
export type UsageResponse = z.infer<typeof usageResponseSchema>;

// ---------------------------------------------------------------------------------------------
// PUT /internal/limits

export const planLimitsSchema = z.object({
  contacts: limit,
  emails_per_month: limit,
  workspaces: limit,
  members: limit,
  active_automations: limit,
  sending_domains: limit,
  webhook_endpoints: limit,
  message_retention_days: z.int().positive(),
  file_storage_mb: limit,
});
export type PlanLimits = z.infer<typeof planLimitsSchema>;

export const planFeaturesSchema = z.object({
  ab_testing: z.boolean(),
  custom_console_domain: z.boolean(),
  white_label: z.boolean(),
  priority_support: z.boolean(),
  powered_by_badge: z.boolean(),
  ai_enabled: z.boolean(),
});
export type PlanFeatures = z.infer<typeof planFeaturesSchema>;

/** Provedores de IA do assistente embutido (o cliente usa a própria chave). */
export const AI_PROVIDER_IDS = ['anthropic', 'openai', 'gemini', 'openai_compatible'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

/** Catálogo de IA definido no master: provedores habilitados e o modelo sugerido de cada um. */
export const aiPolicySchema = z.object({
  providers: z
    .array(
      z.object({
        id: z.enum(AI_PROVIDER_IDS),
        enabled: z.boolean(),
        suggested_model: z.string().trim().min(1).max(200).nullable(),
      }),
    )
    .max(10),
});
export type AiPolicy = z.infer<typeof aiPolicySchema>;

export const limitsBodySchema = z.object({
  plan: z.object({ id: z.uuid(), name: z.string().min(1) }),
  limits: planLimitsSchema,
  features: planFeaturesSchema,
  /** Com excedente ligado, os limites de contatos e emails viram avisos (cobrança à parte). */
  overage_enabled: z.boolean(),
  /** Envios por segundo definidos pelo master para este cliente. */
  sending_rate_per_second: z.number().positive(),
  /** Catálogo de IA (opcional: silos antigos e dev sem master usam o padrão do engine). */
  ai: aiPolicySchema.optional(),
});
export type LimitsBody = z.infer<typeof limitsBodySchema>;

// ---------------------------------------------------------------------------------------------
// POST /internal/suspend e POST /internal/resume

export const openInvoiceSchema = z.object({
  amount_cents: count,
  due_date: calendarDate,
  invoice_url: z.url(),
  pix_copy_paste: z.string().optional(),
  pix_qr_code_png_base64: z.string().optional(),
  boleto_url: z.url().optional(),
});
export type OpenInvoice = z.infer<typeof openInvoiceSchema>;

export const suspendBodySchema = z.object({
  /** `billing`: tela de bloqueio, envios pausados, API 402. A parada do engine é feita pelo orquestrador. */
  level: z.literal('billing'),
  reason: z.string().min(1).max(500),
  open_invoice: openInvoiceSchema.optional(),
});
export type SuspendBody = z.infer<typeof suspendBodySchema>;

export const resumeBodySchema = z.object({ reason: z.string().min(1).max(500) });
export type ResumeBody = z.infer<typeof resumeBodySchema>;

// ---------------------------------------------------------------------------------------------
// POST /internal/support-session

export const supportSessionBodySchema = z.object({
  operator: z.object({ id: z.uuid(), name: z.string().min(1), email: z.email() }),
  reason: z.string().min(1).max(500),
  /** Validade do token; máximo de 15 minutos (seção 3.5). */
  ttl_seconds: z.int().min(60).max(900).default(900),
});
export type SupportSessionBody = z.input<typeof supportSessionBodySchema>;

export const supportSessionResponseSchema = z.object({
  login_url: z.url(),
  expires_at: instant,
});
export type SupportSessionResponse = z.infer<typeof supportSessionResponseSchema>;

// ---------------------------------------------------------------------------------------------
// POST /internal/announcements (substitui o conjunto de comunicados ativos)

export const announcementSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(5000),
  severity: z.enum(['info', 'warning', 'critical']),
  starts_at: instant,
  ends_at: instant.nullable(),
});
export type Announcement = z.infer<typeof announcementSchema>;

export const announcementsBodySchema = z.object({ announcements: z.array(announcementSchema).max(50) });
export type AnnouncementsBody = z.infer<typeof announcementsBodySchema>;

// ---------------------------------------------------------------------------------------------
// POST /internal/bootstrap (provisionamento; idempotente para o mesmo owner)

export const bootstrapBodySchema = z.object({
  tenant: z.object({ id: z.uuid(), slug, display_name: z.string().min(1).max(200) }),
  owner: z.object({ email: z.email(), name: z.string().min(1).max(200) }),
  settings: limitsBodySchema,
});
export type BootstrapBody = z.infer<typeof bootstrapBodySchema>;

export const bootstrapResponseSchema = z.object({
  owner_user_id: z.uuid(),
  /** Link de primeiro acesso (definição de senha), enviado no email de boas-vindas. */
  activation_url: z.url(),
  already_bootstrapped: z.boolean(),
});
export type BootstrapResponse = z.infer<typeof bootstrapResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Engine → master

export const heartbeatBodySchema = z.object({
  tenant_id: z.uuid(),
  version: z.string(),
  sent_at: instant,
  status: z.enum(['ok', 'degraded']),
});
export type HeartbeatBody = z.infer<typeof heartbeatBodySchema>;

/** Uso diário; idempotente por (tenant_id, date): reenvio substitui. */
export const usageReportBodySchema = z.object({
  tenant_id: z.uuid(),
  usage: dailyUsageSchema,
});
export type UsageReportBody = z.infer<typeof usageReportBodySchema>;

/** Resumo de cobrança para a página "Plano e uso" do console (o engine pede; o master responde). */
export const billingSummaryBodySchema = z.object({ tenant_id: z.uuid() });
export type BillingSummaryBody = z.infer<typeof billingSummaryBodySchema>;

export const billingSummaryResponseSchema = z.object({
  billing_mode: z.enum(['standard', 'custom_price', 'discount', 'courtesy']),
  billing_cycle: z.enum(['monthly', 'yearly']),
  cycle_value_cents: count,
  courtesy_ends_at: instant.nullable(),
  next_due_date: calendarDate.nullable(),
  payments: z.array(
    z.object({
      description: z.string(),
      due_date: calendarDate,
      value_cents: count,
      status: z.string(),
      paid_on: calendarDate.nullable(),
      invoice_url: z.string().nullable(),
    }),
  ),
  invoices: z.array(
    z.object({
      number: z.string().nullable(),
      status: z.string(),
      value_cents: count,
      pdf_url: z.string().nullable(),
    }),
  ),
});
export type BillingSummary = z.infer<typeof billingSummaryResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Tabela de rotas

export const okResponseSchema = z.object({ ok: z.literal(true) });
const emptyResponse = okResponseSchema;

export const engineInternalRoutes = {
  health: { method: 'GET', path: '/internal/health', response: healthResponseSchema },
  usage: { method: 'GET', path: '/internal/usage', query: usageQuerySchema, response: usageResponseSchema },
  limits: { method: 'PUT', path: '/internal/limits', body: limitsBodySchema, response: emptyResponse },
  suspend: { method: 'POST', path: '/internal/suspend', body: suspendBodySchema, response: emptyResponse },
  resume: { method: 'POST', path: '/internal/resume', body: resumeBodySchema, response: emptyResponse },
  supportSession: {
    method: 'POST',
    path: '/internal/support-session',
    body: supportSessionBodySchema,
    response: supportSessionResponseSchema,
  },
  announcements: {
    method: 'POST',
    path: '/internal/announcements',
    body: announcementsBodySchema,
    response: emptyResponse,
  },
  bootstrap: {
    method: 'POST',
    path: '/internal/bootstrap',
    body: bootstrapBodySchema,
    response: bootstrapResponseSchema,
  },
} as const;

// ---------------------------------------------------------------------------------------------
// Domínios de envio (engine → master): o master tem as credenciais da AWS e o registro global

/** Nome de domínio em minúsculas (sem esquema, porta ou caminho). */
export const domainNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Domínio inválido.');

export const sendingDomainBodySchema = z.object({ tenant_id: z.uuid(), domain: domainNameSchema });
export type SendingDomainBody = z.infer<typeof sendingDomainBodySchema>;

/** Domínio próprio do console (recurso `custom_console_domain`); nulo = remover. */
export const consoleDomainBodySchema = z.object({ tenant_id: z.uuid(), domain: domainNameSchema.nullable() });
export type ConsoleDomainBody = z.infer<typeof consoleDomainBodySchema>;

export const dnsRecordSchema = z.object({
  /** O que o registro faz, para o assistente explicar em linguagem simples. */
  purpose: z.enum(['dkim', 'mail_from_mx', 'mail_from_spf', 'dmarc']),
  type: z.enum(['CNAME', 'MX', 'TXT']),
  name: z.string(),
  value: z.string(),
  priority: z.int().optional(),
});
export type DnsRecord = z.infer<typeof dnsRecordSchema>;

export const identityStatusSchema = z.enum(['pending', 'success', 'failed', 'temporary_failure', 'not_started']);
export type IdentityStatus = z.infer<typeof identityStatusSchema>;

export const sendingDomainResponseSchema = z.object({
  domain: z.string(),
  mail_from_domain: z.string(),
  region: z.string(),
  records: z.array(dnsRecordSchema),
});
export type SendingDomainResponse = z.infer<typeof sendingDomainResponseSchema>;

export const sendingDomainStatusSchema = z.object({
  domain: z.string(),
  verified_for_sending: z.boolean(),
  dkim_status: identityStatusSchema,
  mail_from_status: identityStatusSchema,
});
export type SendingDomainStatus = z.infer<typeof sendingDomainStatusSchema>;

/**
 * Emails de sistema do silo (código de acesso, convites, confirmação de inscrição) em produção: saem
 * pelo master, com a identidade da plataforma (`mail.argosmail.com.br`), não pela credencial do silo.
 */
export const systemEmailBodySchema = z.object({
  tenant_id: z.uuid(),
  to: z.email(),
  subject: z.string().min(1).max(300),
  text: z.string().max(100_000),
  html: z.string().max(300_000),
});
export type SystemEmailBody = z.infer<typeof systemEmailBodySchema>;

/**
 * Rotas do master chamadas pelos engines. Assinadas com o segredo do silo; o master acha o segredo
 * pelo `tenant_id` do corpo antes de conferir a assinatura.
 */
export const masterInternalRoutes = {
  heartbeat: { method: 'POST', path: '/internal/heartbeat', body: heartbeatBodySchema, response: emptyResponse },
  usageReport: {
    method: 'POST',
    path: '/internal/usage-reports',
    body: usageReportBodySchema,
    response: emptyResponse,
  },
  billingSummary: {
    method: 'POST',
    path: '/internal/billing-summaries',
    body: billingSummaryBodySchema,
    response: billingSummaryResponseSchema,
  },
  /** Reserva o domínio no registro global e cria a identidade no SES (409 se for de outro cliente). */
  createSendingDomain: {
    method: 'POST',
    path: '/internal/sending-domains',
    body: sendingDomainBodySchema,
    response: sendingDomainResponseSchema,
  },
  sendingDomainStatus: {
    method: 'POST',
    path: '/internal/sending-domain-checks',
    body: sendingDomainBodySchema,
    response: sendingDomainStatusSchema,
  },
  systemEmail: {
    method: 'POST',
    path: '/internal/system-emails',
    body: systemEmailBodySchema,
    response: emptyResponse,
  },
  removeSendingDomain: {
    method: 'POST',
    path: '/internal/sending-domain-removals',
    body: sendingDomainBodySchema,
    response: emptyResponse,
  },
  /** Liga (ou desliga, com `domain: null`) o domínio próprio do console no orquestrador. */
  consoleDomain: {
    method: 'PUT',
    path: '/internal/console-domain',
    body: consoleDomainBodySchema,
    response: emptyResponse,
  },
} as const;
