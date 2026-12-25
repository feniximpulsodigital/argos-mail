/**
 * Banco do Painel Master (ADR-0003, ADR-0007). Valores em dinheiro são centavos inteiros (ADR-0013);
 * segredos ficam cifrados com a SecretBox (colunas `*_enc`, ADR-0012).
 */
import type { AiProviderId, PlanFeatures, PlanLimits } from '@argos/shared/internal-api';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const money = () => bigint({ mode: 'number' });

// ---------------------------------------------------------------------------------------------
// Usuários do master, sessões e auditoria

export const userRole = pgEnum('user_role', ['owner', 'financeiro', 'suporte']);

export const users = pgTable('users', {
  id: uuid().primaryKey(),
  email: text().notNull().unique(),
  name: text().notNull(),
  role: userRole().notNull(),
  passwordHash: text().notNull(),
  totpSecretEnc: text(),
  totpEnabledAt: timestamp({ withTimezone: true }),
  totpLastStep: bigint({ mode: 'number' }),
  failedLogins: integer().notNull().default(0),
  lockedUntil: timestamp({ withTimezone: true }),
  disabledAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
});

export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text().notNull(),
    usedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

/** `pending_2fa`: senha conferida, falta o segundo fator. `active`: sessão completa. */
export const sessionStage = pgEnum('session_stage', ['pending_2fa', 'active']);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text().notNull().unique(),
    csrfToken: text().notNull(),
    stage: sessionStage().notNull(),
    ip: text(),
    userAgent: text(),
    createdAt: createdAt(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

/** Só aceita inclusão (trigger na migration impede UPDATE e DELETE). */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid().primaryKey(),
    actorUserId: uuid(),
    actorLabel: text().notNull(),
    action: text().notNull(),
    targetType: text(),
    targetId: text(),
    ip: text(),
    allowed: boolean().notNull(),
    details: jsonb().$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_created_idx').on(t.createdAt), index('audit_log_target_idx').on(t.targetType, t.targetId)],
);

export const internalRequestNonces = pgTable(
  'internal_request_nonces',
  {
    nonce: text().primaryKey(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [index('internal_request_nonces_expires_at_idx').on(t.expiresAt)],
);

// ---------------------------------------------------------------------------------------------
// Planos e versões de preço (seção 3.6)

// Os JSONs de plano ficam no mesmo formato (snake_case) da API e do contrato interno.

export interface PlanOverage {
  enabled: boolean;
  per_thousand_emails_cents: number;
  per_thousand_contacts_cents: number;
}

/** CPU em núcleos e memória em MB, por serviço do silo. */
export interface SiloResources {
  engine: { cpu: number; memory_mb: number };
  database: { cpu: number; memory_mb: number };
}

export const planVisibility = pgEnum('plan_visibility', ['public', 'private']);
export const planStatus = pgEnum('plan_status', ['active', 'archived']);

export const plans = pgTable('plans', {
  id: uuid().primaryKey(),
  slug: text().notNull().unique(),
  name: text().notNull(),
  description: text().notNull().default(''),
  benefits: jsonb().$type<string[]>().notNull().default([]),
  visibility: planVisibility().notNull().default('public'),
  highlighted: boolean().notNull().default(false),
  trialDays: integer().notNull().default(0),
  sortOrder: integer().notNull().default(0),
  status: planStatus().notNull().default('active'),
  limits: jsonb().$type<PlanLimits>().notNull(),
  features: jsonb().$type<PlanFeatures>().notNull(),
  overage: jsonb().$type<PlanOverage>().notNull(),
  resources: jsonb().$type<SiloResources>().notNull(),
  sendingRatePerSecond: integer().notNull().default(5),
  currentPriceVersionId: uuid(),
  createdAt: createdAt(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Cada mudança de preço cria uma versão nova; assinantes continuam na versão deles. */
export const planPriceVersions = pgTable(
  'plan_price_versions',
  {
    id: uuid().primaryKey(),
    planId: uuid()
      .notNull()
      .references(() => plans.id),
    version: integer().notNull(),
    monthlyCents: money().notNull(),
    yearlyCents: money().notNull(),
    createdByUserId: uuid(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('plan_price_versions_plan_version_uq').on(t.planId, t.version)],
);

// ---------------------------------------------------------------------------------------------
// Servidores (VPS com Easypanel, ou Docker local em dev)

export const serverKind = pgEnum('server_kind', ['easypanel', 'docker_local']);
export const serverStatus = pgEnum('server_status', ['active', 'draining', 'disabled']);

export interface ServerCapacity {
  memoryUsedPct: number | null;
  diskUsedPct: number | null;
  cpuUsedPct: number | null;
  memoryTotalMb: number | null;
  measuredAt: string;
}

export const servers = pgTable('servers', {
  id: uuid().primaryKey(),
  name: text().notNull().unique(),
  kind: serverKind().notNull(),
  apiUrl: text(),
  apiTokenEnc: text(),
  /** IP público do servidor: o DNS da plataforma aponta `<slug>.<domínio>` para ele. */
  publicIpv4: text(),
  /** Id do destino S3 de backups no Easypanel (configurado uma vez por servidor). */
  backupStorageProviderId: text(),
  status: serverStatus().notNull().default('active'),
  maxMemoryPct: integer().notNull().default(80),
  maxDiskPct: integer().notNull().default(80),
  /** Máximo de silos neste servidor; nulo = sem limite, 0 = nenhum silo novo. */
  maxSilos: integer(),
  lastCapacity: jsonb().$type<ServerCapacity>(),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------------------------
// Clientes (tenants) — seção 3.2

export const tenantStatus = pgEnum('tenant_status', [
  'pending_payment',
  'provisioning',
  'active',
  'suspended',
  'canceled',
  'deleted',
]);
export const billingMode = pgEnum('billing_mode', ['standard', 'custom_price', 'discount', 'courtesy']);
export const billingCycle = pgEnum('billing_cycle', ['monthly', 'yearly']);
export const tenantOrigin = pgEnum('tenant_origin', ['manual', 'checkout']);
export const documentType = pgEnum('document_type', ['cpf', 'cnpj']);

export interface PostalAddress {
  postalCode: string;
  street: string;
  number: string;
  complement?: string | undefined;
  district: string;
  city: string;
  state: string;
}

export interface TenantDiscount {
  kind: 'percent' | 'fixed';
  /** Pontos-base (percent) ou centavos (fixed). */
  value: number;
  /** `null` = permanente. */
  months: number | null;
}

export const tenants = pgTable(
  'tenants',
  {
    id: uuid().primaryKey(),
    slug: text().notNull().unique(),
    legalName: text().notNull(),
    displayName: text().notNull(),
    documentType: documentType().notNull(),
    document: text().notNull(),
    municipalRegistration: text(),
    address: jsonb().$type<PostalAddress>().notNull(),
    contactName: text().notNull(),
    contactEmail: text().notNull(),
    billingEmail: text().notNull(),
    phone: text(),
    planId: uuid()
      .notNull()
      .references(() => plans.id),
    priceVersionId: uuid()
      .notNull()
      .references(() => planPriceVersions.id),
    billingCycle: billingCycle().notNull().default('monthly'),
    billingMode: billingMode().notNull().default('standard'),
    customPriceCents: money(),
    discount: jsonb().$type<TenantDiscount>(),
    courtesyEndsAt: timestamp({ withTimezone: true }),
    courtesyEndAction: text().$type<'convert' | 'suspend'>(),
    status: tenantStatus().notNull(),
    origin: tenantOrigin().notNull(),
    customDomain: text(),
    /** Cliente no Asaas (Fase 3). */
    asaasCustomerId: text(),
    /** Prazo extra concedido pelo dono: atraso até esta data não suspende. */
    graceUntil: date({ mode: 'string' }),
    suspendedAt: timestamp({ withTimezone: true }),
    /** Por que está suspenso: atraso, fim de cortesia ou ação manual. */
    suspensionCause: text().$type<'billing' | 'courtesy' | 'manual'>(),
    /** Ciclos já pagos com desconto (desconto por N meses). */
    discountCyclesUsed: integer().notNull().default(0),
    /** Hash do token que o comprador usa para acompanhar o pedido no site. */
    checkoutTokenHash: text(),
    /** Lembretes de carrinho abandonado já enviados (1 h, 24 h). */
    cartRemindersSent: integer().notNull().default(0),
    lastDunningReminderAt: timestamp({ withTimezone: true }),
    /** IA bloqueada só para este cliente (MCP e assistente), além da chave geral e do plano. */
    aiBlocked: boolean().notNull().default(false),
    createdByUserId: uuid(),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('tenants_status_idx').on(t.status), index('tenants_document_idx').on(t.document)],
);

/** Histórico do tenant: mudanças de estado e de modo de cobrança, notas internas (autor e motivo). */
export const tenantEvents = pgTable(
  'tenant_events',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    kind: text()
      .$type<
        | 'status_change'
        | 'billing_mode_change'
        | 'note'
        | 'provisioning'
        | 'plan_change'
        | 'billing'
        | 'support'
        | 'sending'
        | 'ai'
      >()
      .notNull(),
    fromStatus: tenantStatus(),
    toStatus: tenantStatus(),
    actorUserId: uuid(),
    actorLabel: text().notNull(),
    reason: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('tenant_events_tenant_idx').on(t.tenantId, t.createdAt)],
);

// ---------------------------------------------------------------------------------------------
// Silos e provisionamento (seção 3.3)

export const silos = pgTable('silos', {
  tenantId: uuid()
    .primaryKey()
    .references(() => tenants.id),
  serverId: uuid()
    .notNull()
    .references(() => servers.id),
  projectName: text().notNull(),
  engineImage: text().notNull(),
  internalUrl: text(),
  publicUrl: text(),
  encryptionKeyEnc: text().notNull(),
  internalSecretEnc: text().notNull(),
  dbPasswordEnc: text().notNull(),
  lastHealth: jsonb().$type<Record<string, unknown>>(),
  lastHealthAt: timestamp({ withTimezone: true }),
  lastHealthOk: boolean(),
  lastHeartbeatAt: timestamp({ withTimezone: true }),
  engineVersion: text(),
  /** O engine já aplicou a suspensão (tela de bloqueio, 402)? Sincronizado pelo job de cobrança. */
  engineSuspended: boolean().notNull().default(false),
  /** Engine parado por economia depois de N dias suspenso (seção 4.4). */
  engineStoppedAt: timestamp({ withTimezone: true }),
  /** Recursos do SES (passo aws_resources). A chave IAM do silo fica cifrada (JSON). */
  sesRegion: text(),
  sesTenantName: text(),
  sesConfigurationSet: text(),
  snsTopicArn: text(),
  sesCredentialsEnc: text(),
  /** Envio pausado pela plataforma (reputação, abuso): o configuration set fica com envio desligado. */
  sendingPausedAt: timestamp({ withTimezone: true }),
  sendingPauseReason: text(),
  createdAt: createdAt(),
});

export const runStatus = pgEnum('run_status', ['pending', 'running', 'succeeded', 'failed']);

export const provisioningRuns = pgTable(
  'provisioning_runs',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    kind: text().$type<'provision' | 'deprovision'>().notNull(),
    status: runStatus().notNull().default('pending'),
    error: text(),
    createdAt: createdAt(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index('provisioning_runs_tenant_idx').on(t.tenantId, t.createdAt),
    // No máximo uma execução em aberto por tenant.
    uniqueIndex('provisioning_runs_open_uq')
      .on(t.tenantId)
      .where(sql`status in ('pending', 'running')`),
  ],
);

export const provisioningSteps = pgTable(
  'provisioning_steps',
  {
    runId: uuid()
      .notNull()
      .references(() => provisioningRuns.id, { onDelete: 'cascade' }),
    step: text().notNull(),
    position: integer().notNull(),
    status: runStatus().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    error: text(),
    output: jsonb().$type<Record<string, unknown>>(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.step] })],
);

// ---------------------------------------------------------------------------------------------
// Alertas (seção 3.4)

export const alertSeverity = pgEnum('alert_severity', ['info', 'warning', 'critical']);

export const alerts = pgTable(
  'alerts',
  {
    id: uuid().primaryKey(),
    /** Evita duplicar o mesmo alerta aberto (ex.: `silo_down:<tenant>`). */
    dedupeKey: text().notNull(),
    kind: text().notNull(),
    severity: alertSeverity().notNull(),
    message: text().notNull(),
    tenantId: uuid().references(() => tenants.id),
    serverId: uuid().references(() => servers.id),
    openedAt: createdAt(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex('alerts_open_dedupe_uq')
      .on(t.dedupeKey)
      .where(sql`resolved_at is null`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Cobrança: Asaas, NFS-e, régua, excedente (seção 4, Fase 3)

/** Dados da NFS-e (seção 4.6). Alíquotas em pontos-base (2% = 200). */
export interface FiscalSettings {
  municipal_service_id: string | null;
  municipal_service_code: string | null;
  municipal_service_name: string;
  service_description: string;
  observations: string;
  iss_bp: number;
  retain_iss: boolean;
  pis_bp: number;
  cofins_bp: number;
  csll_bp: number;
  inss_bp: number;
  ir_bp: number;
}

export interface BillingSettings {
  /** Parar o engine depois de N dias suspenso por atraso (0 = nunca). */
  stop_engine_after_days: number;
  /** Pró-rata menor que isso vai para a próxima fatura em vez de virar cobrança avulsa. */
  min_charge_cents: number;
  /** Vencimento da cobrança avulsa de upgrade (dias). */
  upgrade_due_days: number;
  /** Vencimento da primeira cobrança de cliente criado no master (dias). */
  manual_first_due_days: number;
  courtesy_default_end_action: 'convert' | 'suspend';
}

export interface CostSettings {
  /** Custo de envio em micro-dólares por mil emails (US$ 0,20 = 200_000). */
  send_cost_usd_micros_per_thousand: number;
  /** Cotação de referência em centavos de real por dólar (R$ 5,80 = 580). */
  usd_brl_cents: number;
  infra_cost_cents_per_silo: number;
  payment_fee_bp: number;
  payment_fee_fixed_cents: number;
  tax_bp: number;
}

export const DEFAULT_BILLING_SETTINGS: BillingSettings = {
  stop_engine_after_days: 30,
  min_charge_cents: 500,
  upgrade_due_days: 3,
  manual_first_due_days: 3,
  courtesy_default_end_action: 'suspend',
};

export const DEFAULT_COST_SETTINGS: CostSettings = {
  send_cost_usd_micros_per_thousand: 200_000,
  usd_brl_cents: 580,
  infra_cost_cents_per_silo: 0,
  payment_fee_bp: 0,
  payment_fee_fixed_cents: 0,
  tax_bp: 0,
};

/**
 * IA (seção 5.15): chave geral da plataforma e catálogo de provedores do assistente (habilitado e
 * modelo sugerido de cada um). Vai para os silos junto com os limites do plano.
 */
export interface AiPlatformSettings {
  enabled: boolean;
  providers: { id: AiProviderId; enabled: boolean; suggested_model: string | null }[];
}

export const DEFAULT_AI_SETTINGS: AiPlatformSettings = {
  enabled: true,
  providers: [
    { id: 'anthropic', enabled: true, suggested_model: 'claude-opus-5-5' },
    { id: 'openai', enabled: true, suggested_model: null },
    { id: 'gemini', enabled: true, suggested_model: null },
    { id: 'openai_compatible', enabled: true, suggested_model: null },
  ],
};

/** Configuração da plataforma (linha única). */
export const platformSettings = pgTable(
  'platform_settings',
  {
    id: integer().primaryKey().default(1),
    asaasEnvironment: text().$type<'sandbox' | 'production'>().notNull().default('sandbox'),
    asaasApiKeyEnc: text(),
    asaasWebhookId: text(),
    asaasWebhookTokenEnc: text(),
    fiscal: jsonb().$type<FiscalSettings>(),
    billing: jsonb().$type<BillingSettings>().notNull().default(DEFAULT_BILLING_SETTINGS),
    costs: jsonb().$type<CostSettings>().notNull().default(DEFAULT_COST_SETTINGS),
    ai: jsonb().$type<AiPlatformSettings>().notNull().default(DEFAULT_AI_SETTINGS),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  () => [check('platform_settings_singleton', sql`id = 1`)],
);

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    asaasSubscriptionId: text().notNull().unique(),
    cycle: billingCycle().notNull(),
    valueCents: money().notNull(),
    status: text().$type<'active' | 'inactive' | 'deleted'>().notNull(),
    invoiceSettingsConfigured: boolean().notNull().default(false),
    /** Cancelada pelo próprio master (o webhook de exclusão não cancela o tenant). */
    canceledByUs: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('subscriptions_active_tenant_uq')
      .on(t.tenantId)
      .where(sql`status = 'active'`),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    asaasPaymentId: text().notNull().unique(),
    asaasSubscriptionId: text(),
    kind: text().$type<'subscription' | 'proration' | 'overage' | 'other'>().notNull(),
    valueCents: money().notNull(),
    /** Crédito de downgrade já abatido desta cobrança. */
    creditAppliedCents: money().notNull().default(0),
    status: text().notNull(),
    dueDate: date({ mode: 'string' }).notNull(),
    description: text().notNull().default(''),
    invoiceUrl: text(),
    bankSlipUrl: text(),
    paidOn: date({ mode: 'string' }),
    deleted: boolean().notNull().default(false),
    /** Lembretes já enviados ("d-3", "d0"). */
    remindersSent: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('payments_tenant_idx').on(t.tenantId, t.dueDate), index('payments_status_idx').on(t.status, t.dueDate)],
);

export const invoices = pgTable(
  'invoices',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    asaasInvoiceId: text().notNull().unique(),
    asaasPaymentId: text(),
    status: text().notNull(),
    valueCents: money(),
    number: text(),
    pdfUrl: text(),
    xmlUrl: text(),
    statusDescription: text(),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('invoices_tenant_idx').on(t.tenantId)],
);

/** Eventos de webhook do Asaas, pelo `id` do evento: entrega duplicada não repete o efeito. */
export const asaasEvents = pgTable(
  'asaas_events',
  {
    id: text().primaryKey(),
    event: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    /** `webhook` ou `reconciliation` (evento sintetizado a partir da API). */
    source: text().$type<'webhook' | 'reconciliation'>().notNull().default('webhook'),
    receivedAt: createdAt(),
    processedAt: timestamp({ withTimezone: true }),
    attempts: integer().notNull().default(0),
    lastError: text(),
  },
  (t) => [
    index('asaas_events_pending_idx')
      .on(t.receivedAt)
      .where(sql`processed_at is null`),
  ],
);

/** Crédito de downgrade, abatido das próximas cobranças da assinatura (o Asaas não tem saldo). */
export const billingCredits = pgTable(
  'billing_credits',
  {
    id: uuid().primaryKey(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    amountCents: money().notNull(),
    remainingCents: money().notNull(),
    reason: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('billing_credits_tenant_idx').on(t.tenantId)],
);

/** Fechamento de excedente por mês (idempotente por tenant e mês). */
export const overageCharges = pgTable(
  'overage_charges',
  {
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    /** `AAAA-MM`. */
    month: text().notNull(),
    emailsSent: integer().notNull(),
    emailsOver: integer().notNull(),
    contactsPeak: integer().notNull(),
    contactsOver: integer().notNull(),
    amountCents: money().notNull(),
    asaasPaymentId: text(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.month] })],
);

/**
 * "Migrar assinantes" (seção 3.6): leva quem está numa versão de preço antiga do plano para a versão
 * escolhida, com aviso por email `noticeDays` antes. Agendada → aplicada pelo job diário em `effectiveOn`.
 */
export const priceMigrations = pgTable(
  'price_migrations',
  {
    id: uuid().primaryKey(),
    planId: uuid()
      .notNull()
      .references(() => plans.id),
    toPriceVersionId: uuid()
      .notNull()
      .references(() => planPriceVersions.id),
    noticeDays: integer().notNull(),
    effectiveOn: date({ mode: 'string' }).notNull(),
    status: text().$type<'scheduled' | 'applied' | 'canceled'>().notNull().default('scheduled'),
    /** Clientes avisados no agendamento. */
    notifiedCount: integer().notNull().default(0),
    /** Clientes migrados na aplicação (e os que falharam, com alerta). */
    appliedCount: integer().notNull().default(0),
    failedCount: integer().notNull().default(0),
    createdByUserId: uuid(),
    createdAt: createdAt(),
    appliedAt: timestamp({ withTimezone: true }),
    canceledAt: timestamp({ withTimezone: true }),
  },
  (t) => [index('price_migrations_status_idx').on(t.status, t.effectiveOn)],
);

/** Uso diário enviado pelos engines (`POST /internal/usage-reports`); reenvio substitui. */
export const usageDaily = pgTable(
  'usage_daily',
  {
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    date: date({ mode: 'string' }).notNull(),
    emailsSent: integer().notNull(),
    contactsTotal: integer().notNull(),
    workspaces: integer().notNull(),
    members: integer().notNull(),
    bounces: integer().notNull(),
    complaints: integer().notNull(),
    aiAssistantRequests: integer().notNull(),
    mcpToolCalls: integer().notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.date] })],
);

/**
 * Comunicados da plataforma para os clientes (seção 3.5): aparecem no console de todos os silos
 * entre `startsAt` e `endsAt`. O conjunto vigente e futuro é reenviado a cada mudança e no job diário.
 */
export const announcements = pgTable(
  'announcements',
  {
    id: uuid().primaryKey(),
    title: text().notNull(),
    body: text().notNull(),
    severity: text().$type<'info' | 'warning' | 'critical'>().notNull(),
    startsAt: timestamp({ withTimezone: true }).notNull(),
    endsAt: timestamp({ withTimezone: true }),
    createdByUserId: uuid(),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('announcements_period_idx').on(t.startsAt, t.endsAt)],
);

/**
 * Registro global de domínios de envio (seção 3.8): um domínio pertence a um só cliente. A identidade
 * no SES é da plataforma; o engine guarda o seu próprio cadastro e consulta o status por aqui.
 */
export const sendingDomains = pgTable(
  'sending_domains',
  {
    id: uuid().primaryKey(),
    domain: text().notNull(),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    mailFromDomain: text().notNull(),
    dkimStatus: text().notNull().default('pending'),
    mailFromStatus: text().notNull().default('pending'),
    verifiedAt: timestamp({ withTimezone: true }),
    lastCheckedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('sending_domains_domain_idx').on(t.domain), index('sending_domains_tenant_idx').on(t.tenantId)],
);

// ---------------------------------------------------------------------------------------------
// Versões do engine e rollout (seção 3.7): por cliente ou em ondas, com rollback automático

export const engineVersions = pgTable('engine_versions', {
  id: uuid().primaryKey(),
  /** Versão que o engine informa no `/internal/health` (ex.: 1.4.0). */
  version: text().notNull().unique(),
  /** Imagem Docker (ex.: ghcr.io/dono/argos-engine:1.4.0). */
  image: text().notNull(),
  notes: text(),
  /** Usada nos silos novos (uma só). */
  isDefault: boolean().notNull().default(false),
  createdBy: text().notNull(),
  createdAt: createdAt(),
});

export const rolloutStatus = pgEnum('rollout_status', ['running', 'completed', 'halted']);
export const rolloutItemStatus = pgEnum('rollout_item_status', [
  'pending',
  'updating',
  'succeeded',
  'rolled_back',
  'failed',
  'skipped',
]);

export const engineRollouts = pgTable(
  'engine_rollouts',
  {
    id: uuid().primaryKey(),
    /** `upgrade` leva os silos para a versão; `rollback` devolve cada silo à imagem anterior. */
    kind: text().$type<'upgrade' | 'rollback'>().notNull(),
    versionId: uuid().references(() => engineVersions.id),
    status: rolloutStatus().notNull().default('running'),
    haltReason: text(),
    createdBy: text().notNull(),
    createdAt: createdAt(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index('engine_rollouts_created_idx').on(t.createdAt)],
);

export const engineRolloutItems = pgTable(
  'engine_rollout_items',
  {
    rolloutId: uuid()
      .notNull()
      .references(() => engineRollouts.id, { onDelete: 'cascade' }),
    tenantId: uuid()
      .notNull()
      .references(() => tenants.id),
    position: integer().notNull(),
    previousImage: text().notNull(),
    targetImage: text().notNull(),
    /** Versão esperada no health depois da troca (nula num rollback para imagem sem versão registrada). */
    targetVersion: text(),
    status: rolloutItemStatus().notNull().default('pending'),
    error: text(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.rolloutId, t.tenantId] }), index('engine_rollout_items_tenant_idx').on(t.tenantId)],
);
