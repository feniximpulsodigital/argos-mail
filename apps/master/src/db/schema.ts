/**
 * Banco do Painel Master (ADR-0003, ADR-0007). Valores em dinheiro são centavos inteiros (ADR-0013);
 * segredos ficam cifrados com a SecretBox (colunas `*_enc`, ADR-0012).
 */
import type { PlanFeatures, PlanLimits } from '@argos/shared/internal-api';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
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
    kind: text().$type<'status_change' | 'billing_mode_change' | 'note' | 'provisioning'>().notNull(),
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
