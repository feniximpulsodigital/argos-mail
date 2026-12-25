import type { DnsRecord, LimitsBody, OpenInvoice } from '@argos/shared/internal-api';
import type { AutomationGraph, AutomationTrigger } from '../automations/graph.ts';
import type { ConditionNode } from '../segments/conditions.ts';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Nonces já usados na API interna (anti-replay, ADR-0005). Linhas expiradas são apagadas periodicamente. */
export const internalRequestNonces = pgTable(
  'internal_request_nonces',
  {
    nonce: text().primaryKey(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [index('internal_request_nonces_expires_at_idx').on(table.expiresAt)],
);

// ---------------------------------------------------------------------------------------------
// Identidade do silo e acesso ao console

/** Suspensão por falta de pagamento, aplicada pelo master (`POST /internal/suspend`, seção 4.4). */
export interface SiloSuspension {
  reason: string;
  since: string;
  open_invoice: OpenInvoice | null;
}

export interface SiloBrand {
  name: string | null;
  /** Arquivo do gerenciador (imagem pública) ou URL https. */
  logo_url: string | null;
  primary_color: string | null;
  accent_color: string | null;
}

/** pending: esperando o CNAME; active: ligado no orquestrador; failed: erro (com o motivo). */
export type ConsoleDomainStatus = 'pending' | 'active' | 'failed';

/** Linha única com a identidade do silo e os limites recebidos do master (bootstrap / PUT /internal/limits). */
export const siloSettings = pgTable(
  'silo_settings',
  {
    id: smallint().primaryKey().default(1),
    tenantId: uuid().notNull(),
    slug: text().notNull(),
    displayName: text().notNull(),
    settings: jsonb().$type<LimitsBody>().notNull(),
    /** Nulo = conta liberada. Com valor: tela de bloqueio no console, API 402 e envios parados. */
    suspension: jsonb().$type<SiloSuspension>(),
    /** O owner pode exigir 2FA de todos os membros (seção 5.1). */
    requireTotp: boolean().notNull().default(false),
    /** Marca própria (seção 5.1, recurso `white_label`): nome, logo e cores no console e nas páginas públicas. */
    brand: jsonb().$type<SiloBrand>(),
    /** Domínio próprio do console (recurso `custom_console_domain`). */
    consoleDomain: text(),
    consoleDomainStatus: text().$type<ConsoleDomainStatus>(),
    consoleDomainError: text(),
    consoleDomainCheckedAt: timestamp({ withTimezone: true }),
    bootstrappedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('silo_settings_singleton', sql`${table.id} = 1`)],
);

export const consoleUserRole = pgEnum('console_user_role', ['owner', 'member']);

export const users = pgTable('users', {
  id: uuid().primaryKey(),
  email: text().notNull().unique(),
  name: text().notNull(),
  role: consoleUserRole().notNull(),
  /** Nulo até o primeiro acesso (definição de senha pelo link de ativação). */
  passwordHash: text(),
  activatedAt: timestamp({ withTimezone: true }),
  disabledAt: timestamp({ withTimezone: true }),
  /** Segredo TOTP cifrado com a chave do silo; o 2FA vale a partir de `totpEnabledAt`. */
  totpSecretEnc: text(),
  totpEnabledAt: timestamp({ withTimezone: true }),
  /** Último passo TOTP aceito (o mesmo código não entra duas vezes). */
  totpLastStep: bigint({ mode: 'number' }),
  failedLogins: integer().notNull().default(0),
  lockedUntil: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Códigos de recuperação do 2FA (10, uso único; só o hash). */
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
  (table) => [index('recovery_codes_user_idx').on(table.userId)],
);

/** Código mágico de acesso por email (6 dígitos, 10 minutos, poucas tentativas). */
export const loginCodes = pgTable(
  'login_codes',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text().notNull(),
    attempts: integer().notNull().default(0),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    usedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('login_codes_user_idx').on(table.userId)],
);

/** Tokens de uso único (ativação de conta); só o hash fica no banco. */
export const userTokens = pgTable(
  'user_tokens',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `activation`: primeiro acesso / convite; `support`: impersonação do suporte (uso único, 15 min). */
    purpose: text().$type<'activation' | 'support'>().notNull(),
    tokenHash: text().notNull().unique(),
    /** Dados do token (no suporte: operador e motivo). */
    data: jsonb().$type<Record<string, unknown>>(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    usedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('user_tokens_user_idx').on(table.userId)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text().notNull().unique(),
    csrfToken: text().notNull(),
    /** `pending_2fa` depois do primeiro fator, quando o 2FA está ativo ou é exigido. */
    stage: text().$type<'pending_2fa' | 'active'>().notNull().default('active'),
    /** Sessão aberta pelo suporte da plataforma (impersonação): quem e por quê. */
    impersonator: jsonb().$type<{ operator_id: string; name: string; email: string; reason: string }>(),
    ip: text(),
    userAgent: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('sessions_user_idx').on(table.userId)],
);

// ---------------------------------------------------------------------------------------------
// Workspaces, membros, chaves de API e audit log (seção 5.1)

export const workspaces = pgTable('workspaces', {
  id: uuid().primaryKey(),
  name: text().notNull(),
  /** Retenção do audit log (dias). */
  auditRetentionDays: integer().notNull().default(365),
  /** Turnstile do formulário público de inscrição (opcional): chave do site e segredo cifrado. */
  turnstileSiteKey: text(),
  turnstileSecretEnc: text(),
  /** Rastreamento (seção 5.9): abertura e clique ligados separadamente. */
  trackOpens: boolean().notNull().default(true),
  trackClicks: boolean().notNull().default(true),
  /** Contato sem consentimento registrado (nulo nos campos dele): rastrear ou não. */
  trackWithoutConsent: boolean().notNull().default(true),
  /** Domínio de rastreamento próprio (CNAME para o console); nulo = URL pública do silo. */
  trackingDomain: text(),
  /**
   * Retenção de dados (seção 5.13), em dias; nulo = guardar (o histórico de mensagens também respeita
   * o limite do plano, `message_retention_days`, o que for menor).
   */
  retentionMessagesDays: integer(),
  retentionContactEventsDays: integer(),
  retentionCustomEventsDays: integer(),
  retentionJourneysDays: integer(),
  retentionAiConversationsDays: integer(),
  /** Contato sem inscrição ativa, sem mensagem e sem evento há X dias é apagado. */
  retentionInactiveContactsDays: integer(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Membro de um workspace com as permissões dele (o owner do silo tem tudo em todos). */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permissions: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index('workspace_members_user_idx').on(table.userId),
  ],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    /** Começo da chave, para reconhecer na lista (o segredo só é mostrado na criação). */
    prefix: text().notNull(),
    secretHash: text().notNull().unique(),
    permissions: text().array().notNull(),
    createdByUserId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('api_keys_workspace_idx').on(table.workspaceId)],
);

/** Somente inclusão (trigger na migration); a retenção apaga linhas antigas por um caminho controlado. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid(),
    actorUserId: uuid(),
    actorApiKeyId: uuid(),
    actorLabel: text().notNull(),
    /** Preenchido quando a ação foi feita pelo suporte da plataforma em nome do cliente. */
    impersonator: text(),
    action: text().notNull(),
    targetType: text(),
    targetId: text(),
    ip: text(),
    allowed: boolean().notNull().default(true),
    details: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('audit_log_workspace_created_idx').on(table.workspaceId, table.createdAt),
    index('audit_log_created_idx').on(table.createdAt),
  ],
);

/** Comunicados da plataforma (substituídos em bloco pelo master). */
export const announcements = pgTable('announcements', {
  id: uuid().primaryKey(),
  title: text().notNull(),
  body: text().notNull(),
  severity: text().$type<'info' | 'warning' | 'critical'>().notNull(),
  startsAt: timestamp({ withTimezone: true }).notNull(),
  endsAt: timestamp({ withTimezone: true }),
});

// ---------------------------------------------------------------------------------------------
// Contatos (seção 5.2)

export const customFieldType = pgEnum('custom_field_type', ['text', 'number', 'date', 'json']);

export const customFields = pgTable(
  'custom_fields',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    label: text().notNull(),
    type: customFieldType().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('custom_fields_workspace_key_idx').on(table.workspaceId, table.key)],
);

export interface ContactAddress {
  street?: string;
  number?: string;
  complement?: string;
  district?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  country?: string;
}

export const contacts = pgTable(
  'contacts',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Normalizado (trim + minúsculas). */
    email: text().notNull(),
    externalId: text(),
    firstName: text(),
    lastName: text(),
    phone: text(),
    address: jsonb().$type<ContactAddress>(),
    language: text(),
    timezone: text(),
    custom: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** Consentimento de rastreamento, separado para abertura e clique (nulo = não informado). */
    trackOpens: boolean(),
    trackClicks: boolean(),
    trackingConsentAt: timestamp({ withTimezone: true }),
    trackingConsentSource: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('contacts_workspace_email_idx').on(table.workspaceId, table.email),
    index('contacts_workspace_external_idx').on(table.workspaceId, table.externalId),
    index('contacts_workspace_id_idx').on(table.workspaceId, table.id),
  ],
);

/** Linha do tempo do contato (inscrições, consentimentos, importações; envios e eventos nas próximas fases). */
export const contactEvents = pgTable(
  'contact_events',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid().notNull(),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    kind: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>(),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('contact_events_contact_idx').on(table.contactId, table.occurredAt)],
);

/** Registro de consentimento (com data e origem): rastreamento e inscrições. */
export const consentRecords = pgTable(
  'consent_records',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid().notNull(),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    kind: text().$type<'tracking_opens' | 'tracking_clicks' | 'subscription'>().notNull(),
    listId: uuid(),
    granted: boolean().notNull(),
    source: text().notNull(),
    ip: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('consent_records_contact_idx').on(table.contactId)],
);

// ---------------------------------------------------------------------------------------------
// Listas e inscrições (seção 5.3)

export const lists = pgTable(
  'lists',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    description: text(),
    visibility: text().$type<'public' | 'private'>().notNull().default('private'),
    doubleOptIn: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('lists_workspace_idx').on(table.workspaceId)],
);

export const subscriptionStatus = pgEnum('subscription_status', [
  'active',
  'pending',
  'unsubscribed',
  'bounced',
  'complained',
]);

export const subscriptions = pgTable(
  'subscriptions',
  {
    listId: uuid()
      .notNull()
      .references(() => lists.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    workspaceId: uuid().notNull(),
    status: subscriptionStatus().notNull(),
    source: text().notNull(),
    /** Hash do token do double opt-in (enquanto `pending`). */
    confirmTokenHash: text(),
    confirmExpiresAt: timestamp({ withTimezone: true }),
    confirmedAt: timestamp({ withTimezone: true }),
    unsubscribedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.listId, table.contactId] }),
    index('subscriptions_contact_idx').on(table.contactId),
    index('subscriptions_list_status_idx').on(table.listId, table.status),
    uniqueIndex('subscriptions_confirm_token_idx').on(table.confirmTokenHash),
  ],
);

/**
 * Memória de descadastros, bounces e reclamações que sobrevive à exclusão do contato (LGPD): só um
 * HMAC do email com a chave do silo. `listId` nulo = vale para todas as listas (bounce, reclamação).
 */
export const suppressions = pgTable(
  'suppressions',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    emailHash: text().notNull(),
    listId: uuid(),
    reason: text().$type<'unsubscribed' | 'bounced' | 'complained'>().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('suppressions_unique').on(table.workspaceId, table.emailHash, table.listId).nullsNotDistinct()],
);

// ---------------------------------------------------------------------------------------------
// Importação CSV (seção 5.2)

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export interface ImportMapping {
  /** Coluna do CSV → campo do contato (`email`, `first_name`, ..., `custom.<chave>`) ou ignorar. */
  columns: Record<string, string>;
  list_ids: string[];
  /** Atualizar contatos que já existem (senão só cria os novos). */
  update_existing: boolean;
}

export interface ImportRowError {
  row: number;
  message: string;
}

export const contactImports = pgTable(
  'contact_imports',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    filename: text().notNull(),
    status: text().$type<'uploaded' | 'queued' | 'running' | 'completed' | 'failed'>().notNull(),
    /** Arquivo enviado; apagado no fim do processamento. */
    content: bytea(),
    mapping: jsonb().$type<ImportMapping>(),
    totalRows: integer().notNull().default(0),
    processedRows: integer().notNull().default(0),
    createdCount: integer().notNull().default(0),
    updatedCount: integer().notNull().default(0),
    skippedCount: integer().notNull().default(0),
    errorCount: integer().notNull().default(0),
    /** Até 1.000 erros por linha, para o relatório. */
    errors: jsonb().$type<ImportRowError[]>().notNull().default([]),
    failure: text(),
    createdByUserId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    durationMs: integer(),
  },
  (table) => [index('contact_imports_workspace_idx').on(table.workspaceId, table.createdAt)],
);

// ---------------------------------------------------------------------------------------------
// Uso e limites do plano

/** Avisos de limite suave já enviados (80% e 100%), um por recurso e período. */
export const limitNotices = pgTable(
  'limit_notices',
  {
    resource: text().notNull(),
    level: integer().notNull(),
    /** `AAAA-MM` para limites mensais; `total` para os absolutos (contatos). */
    period: text().notNull(),
    sentAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.resource, table.level, table.period] })],
);

/** Uso diário do silo (enviado ao master; idempotente por dia). */
export const usageDaily = pgTable('usage_daily', {
  date: text().primaryKey(),
  emailsSent: integer().notNull().default(0),
  contactsTotal: integer().notNull().default(0),
  bounces: integer().notNull().default(0),
  complaints: integer().notNull().default(0),
  workspaces: integer().notNull().default(0),
  members: integer().notNull().default(0),
  aiAssistantRequests: integer().notNull().default(0),
  mcpToolCalls: integer().notNull().default(0),
  reportedAt: timestamp({ withTimezone: true }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------------------------
// Envio (seção 5.6 a 5.9): domínios, remetentes, templates, notificações transacionais, mensagens

export interface DnsSnapshot {
  nameservers: string[];
  /** Gerenciador do DNS reconhecido pelos NS (ex.: "Cloudflare"); nulo = desconhecido. */
  provider: string | null;
  mx: string[];
  spf: string | null;
  dmarc: string | null;
  checkedAt: string;
}

/** Domínios de envio da conta (valem para todos os workspaces); o registro global fica no master. */
export const sendingDomains = pgTable('sending_domains', {
  id: uuid().primaryKey(),
  domain: text().notNull().unique(),
  mailFromDomain: text().notNull(),
  region: text().notNull(),
  records: jsonb().$type<DnsRecord[]>().notNull(),
  dns: jsonb().$type<DnsSnapshot>(),
  status: text().$type<'pending' | 'verified' | 'failed'>().notNull().default('pending'),
  dkimStatus: text().notNull().default('pending'),
  mailFromStatus: text().notNull().default('pending'),
  verifiedAt: timestamp({ withTimezone: true }),
  lastCheckedAt: timestamp({ withTimezone: true }),
  createdByUserId: uuid(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Remetentes de um workspace: qualquer endereço de um domínio verificado da conta. */
export const senders = pgTable(
  'senders',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    domainId: uuid()
      .notNull()
      .references(() => sendingDomains.id, { onDelete: 'cascade' }),
    email: text().notNull(),
    name: text().notNull(),
    replyTo: text(),
    isDefault: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('senders_workspace_email_idx').on(table.workspaceId, table.email)],
);

export type TemplateCategory = 'marketing' | 'transactional' | 'system';

export const templates = pgTable(
  'templates',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    category: text().$type<TemplateCategory>().notNull(),
    currentVersion: integer().notNull().default(1),
    archivedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('templates_workspace_idx').on(table.workspaceId, table.name)],
);

/** Cada gravação cria uma versão nova (somente inclusão); a mensagem aponta a versão usada. */
export const templateVersions = pgTable(
  'template_versions',
  {
    id: uuid().primaryKey(),
    templateId: uuid()
      .notNull()
      .references(() => templates.id, { onDelete: 'cascade' }),
    version: integer().notNull(),
    subject: text().notNull(),
    preheader: text().notNull().default(''),
    editor: text().$type<'blocks' | 'mjml'>().notNull(),
    document: jsonb().$type<Record<string, unknown>>(),
    mjml: text(),
    /** Texto puro escrito à mão; nulo = gerado automaticamente. */
    text: text(),
    /** HTML final (MJML já convertido), com Liquid ainda por renderizar. */
    compiledHtml: text().notNull(),
    compiledText: text().notNull(),
    createdByUserId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('template_versions_template_version_idx').on(table.templateId, table.version)],
);

/** Notificação transacional configurada: template + remetente + rastreamento, chamada pela chave. */
export const transactionalNotifications = pgTable(
  'transactional_notifications',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    name: text().notNull(),
    description: text(),
    templateId: uuid()
      .notNull()
      .references(() => templates.id),
    senderId: uuid()
      .notNull()
      .references(() => senders.id),
    trackOpens: boolean().notNull().default(true),
    trackClicks: boolean().notNull().default(true),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('transactional_notifications_key_idx').on(table.workspaceId, table.key)],
);

export type MessageStream = 'transactional' | 'marketing' | 'system';
export type MessageStatus =
  'queued' | 'sent' | 'delivered' | 'bounced' | 'complained' | 'rejected' | 'failed' | 'suppressed';

export const messages = pgTable(
  'messages',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    stream: text().$type<MessageStream>().notNull(),
    contactId: uuid().references(() => contacts.id, { onDelete: 'set null' }),
    notificationId: uuid(),
    templateId: uuid(),
    templateVersion: integer(),
    /** Id informado pelo cliente para idempotência (único por workspace). */
    externalId: text(),
    fromEmail: text().notNull(),
    fromName: text(),
    replyTo: text(),
    toEmail: text().notNull(),
    subject: text().notNull(),
    status: text().$type<MessageStatus>().notNull(),
    providerMessageId: text(),
    error: text(),
    attempts: integer().notNull().default(0),
    trackOpens: boolean().notNull().default(false),
    trackClicks: boolean().notNull().default(false),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp({ withTimezone: true }),
    deliveredAt: timestamp({ withTimezone: true }),
    openedAt: timestamp({ withTimezone: true }),
    clickedAt: timestamp({ withTimezone: true }),
    bouncedAt: timestamp({ withTimezone: true }),
    complainedAt: timestamp({ withTimezone: true }),
    failedAt: timestamp({ withTimezone: true }),
    /** Campanha de origem (e a variante do teste A/B), para o relatório. */
    broadcastId: uuid().references(() => broadcasts.id, { onDelete: 'set null' }),
    variantId: uuid(),
    /** Descadastro feito pelo link desta mensagem (atribuição no relatório). */
    unsubscribedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    uniqueIndex('messages_workspace_external_idx').on(table.workspaceId, table.externalId),
    index('messages_broadcast_idx').on(table.broadcastId, table.variantId),
    uniqueIndex('messages_provider_idx').on(table.providerMessageId),
    index('messages_workspace_created_idx').on(table.workspaceId, table.createdAt),
    index('messages_contact_idx').on(table.contactId),
  ],
);

export interface StoredAttachment {
  filename: string;
  content_type: string;
  /** Base64. */
  content: string;
  content_id?: string;
  disposition: 'attachment' | 'inline';
}

/**
 * Conteúdo renderizado de uma mensagem. Os anexos ficam cifrados e são apagados depois do envio;
 * o HTML fica para a prévia no histórico.
 */
export const messagePayloads = pgTable('message_payloads', {
  messageId: uuid()
    .primaryKey()
    .references(() => messages.id, { onDelete: 'cascade' }),
  html: text().notNull(),
  text: text().notNull(),
  cc: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  bcc: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  headers: jsonb().$type<Record<string, string>>().notNull().default({}),
  /** URLs originais dos links rastreados (o índice vai no link assinado). */
  links: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  attachmentsEnc: text(),
});

export type MessageEventKind =
  | 'sent'
  | 'delivered'
  | 'bounce'
  | 'soft_bounce'
  | 'complaint'
  | 'reject'
  | 'delivery_delay'
  | 'rendering_failure'
  | 'open'
  | 'click'
  | 'failed';

export const messageEvents = pgTable(
  'message_events',
  {
    id: uuid().primaryKey(),
    messageId: uuid()
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    workspaceId: uuid().notNull(),
    kind: text().$type<MessageEventKind>().notNull(),
    data: jsonb().$type<Record<string, unknown>>(),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('message_events_message_idx').on(table.messageId, table.occurredAt),
    index('message_events_workspace_kind_idx').on(table.workspaceId, table.kind, table.occurredAt),
  ],
);

/** Mensagens SNS já processadas (o SNS entrega pelo menos uma vez). */
export const snsReceipts = pgTable('sns_receipts', {
  messageId: text().primaryKey(),
  receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------------------------
// Campanhas (seção 5.8)

export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'paused' | 'completed' | 'canceled' | 'failed';

export interface BroadcastUtm {
  source?: string | undefined;
  medium?: string | undefined;
  campaign?: string | undefined;
  content?: string | undefined;
  term?: string | undefined;
}

export type AbMetric = 'open' | 'click' | 'manual';

export interface BroadcastAbTest {
  /** Percentual da audiência que recebe as variações (dividido igualmente entre elas). */
  sample_percent: number;
  wait_hours: number;
  metric: AbMetric;
}

/** Teste A/B: enviando a amostra → esperando o resultado → vencedora escolhida (envia o restante). */
export type AbState = 'testing' | 'waiting' | 'decided';

export interface BroadcastVariantCounts {
  variantId: string | null;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
}

export interface BroadcastReportSnapshot {
  variants: BroadcastVariantCounts[];
  links: { url: string; clicks: number; unique: number }[];
  frozen_at: string;
}

export const broadcasts = pgTable(
  'broadcasts',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    status: text().$type<BroadcastStatus>().notNull().default('draft'),
    listIds: uuid().array().notNull(),
    /** Filtro opcional da audiência: só quem também está no segmento (calculado no início do envio). */
    segmentId: uuid().references((): AnyPgColumn => segments.id, { onDelete: 'restrict' }),
    senderId: uuid()
      .notNull()
      .references(() => senders.id, { onDelete: 'restrict' }),
    utm: jsonb().$type<BroadcastUtm>().notNull().default({}),
    trackOpens: boolean().notNull().default(true),
    trackClicks: boolean().notNull().default(true),
    abTest: jsonb().$type<BroadcastAbTest>(),
    abState: text().$type<AbState>(),
    winnerVariantId: uuid(),
    testEndsAt: timestamp({ withTimezone: true }),
    /** Instante do envio agendado; o fuso fica para mostrar ao cliente como ele escolheu. */
    scheduledAt: timestamp({ withTimezone: true }),
    timezone: text().notNull().default('America/Sao_Paulo'),
    /** Destinatários calculados no início do envio (a audiência fica congelada). */
    preparedAt: timestamp({ withTimezone: true }),
    recipientsCount: integer(),
    startedAt: timestamp({ withTimezone: true }),
    pausedAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
    canceledAt: timestamp({ withTimezone: true }),
    failureReason: text(),
    /** Relatório congelado antes de a retenção apagar as mensagens da campanha (seção 5.13). */
    reportSnapshot: jsonb().$type<BroadcastReportSnapshot>(),
    createdByUserId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('broadcasts_workspace_idx').on(table.workspaceId, table.createdAt),
    index('broadcasts_scheduled_idx').on(table.status, table.scheduledAt),
  ],
);

export const broadcastVariants = pgTable(
  'broadcast_variants',
  {
    id: uuid().primaryKey(),
    broadcastId: uuid()
      .notNull()
      .references(() => broadcasts.id, { onDelete: 'cascade' }),
    /** A, B, C, D. */
    label: text().notNull(),
    position: smallint().notNull(),
    templateId: uuid()
      .notNull()
      .references(() => templates.id, { onDelete: 'restrict' }),
    /** Versão congelada no início do envio. */
    templateVersion: integer(),
    /** Assunto próprio da variação (vazio = o do template). */
    subject: text(),
  },
  (table) => [uniqueIndex('broadcast_variants_position_idx').on(table.broadcastId, table.position)],
);

/**
 * Destinatários: a fila durável da campanha. Cada linha sai uma vez; pausar e retomar só mexe no
 * que ainda está `pending`.
 */
export type RecipientStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'canceled';

export const broadcastRecipients = pgTable(
  'broadcast_recipients',
  {
    broadcastId: uuid()
      .notNull()
      .references(() => broadcasts.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    email: text().notNull(),
    variantId: uuid(),
    /** 0 = amostra do teste A/B; 1 = restante (ou todos, sem teste). */
    phase: smallint().notNull().default(1),
    status: text().$type<RecipientStatus>().notNull().default('pending'),
    messageId: uuid(),
    error: text(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true }),
    claimedAt: timestamp({ withTimezone: true }),
    failedAt: timestamp({ withTimezone: true }),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.broadcastId, table.contactId] }),
    index('broadcast_recipients_queue_idx').on(table.broadcastId, table.status, table.phase),
  ],
);

// ---------------------------------------------------------------------------------------------
// Segmentos (seção 5.4)

export type SegmentStatus = 'building' | 'ready';

export const segments = pgTable(
  'segments',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    description: text(),
    definition: jsonb().$type<ConditionNode>().notNull(),
    status: text().$type<SegmentStatus>().notNull().default('building'),
    /** Algo mudou nos contatos desde o último cálculo (o agendador recalcula). */
    dirty: boolean().notNull().default(true),
    /** Tem condição relativa à data de hoje ("nos últimos X dias"): recalcula também todo dia. */
    relativeDates: boolean().notNull().default(false),
    contactsCount: integer().notNull().default(0),
    computedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('segments_workspace_idx').on(table.workspaceId), index('segments_dirty_idx').on(table.dirty)],
);

/** Quem está no segmento no último cálculo (a entrada dispara automações). */
export const segmentMembers = pgTable(
  'segment_members',
  {
    segmentId: uuid()
      .notNull()
      .references(() => segments.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    addedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.segmentId, table.contactId] }),
    index('segment_members_contact_idx').on(table.contactId),
  ],
);

// ---------------------------------------------------------------------------------------------
// Eventos personalizados (seção 5.10)

export const customEvents = pgTable(
  'custom_events',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    properties: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** Valor do evento em centavos (pedido, assinatura); nulo quando não se aplica. */
    valueCents: bigint({ mode: 'number' }),
    /** Id informado pelo cliente (idempotência: o mesmo id não grava duas vezes). */
    externalId: text(),
    occurredAt: timestamp({ withTimezone: true }).notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('custom_events_contact_idx').on(table.contactId, table.name, table.occurredAt),
    index('custom_events_workspace_idx').on(table.workspaceId, table.name, table.occurredAt),
    uniqueIndex('custom_events_external_idx').on(table.workspaceId, table.externalId),
  ],
);

// ---------------------------------------------------------------------------------------------
// Automações e jornadas (seção 5.11)

export type AutomationStatus = 'draft' | 'active' | 'paused';
export type EntryMode = 'once' | 'every';

export const automations = pgTable(
  'automations',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    description: text(),
    status: text().$type<AutomationStatus>().notNull().default('draft'),
    trigger: jsonb().$type<AutomationTrigger>().notNull(),
    /** Condições de entrada (mesmo construtor dos segmentos); nulo = todos que disparam o gatilho. */
    entryConditions: jsonb().$type<ConditionNode>(),
    entryMode: text().$type<EntryMode>().notNull().default('once'),
    /** Meta: quando o contato faz este evento, a jornada termina como concluída. */
    goalEvent: text(),
    graph: jsonb().$type<AutomationGraph>().notNull(),
    /** Último dia (America/Sao_Paulo) em que o gatilho por data rodou. */
    dateTriggerRunOn: text(),
    activatedAt: timestamp({ withTimezone: true }),
    pausedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('automations_workspace_idx').on(table.workspaceId, table.status)],
);

export type JourneyStatus = 'active' | 'completed' | 'exited' | 'failed';

export const journeys = pgTable(
  'journeys',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid().notNull(),
    automationId: uuid()
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    status: text().$type<JourneyStatus>().notNull().default('active'),
    /** Passo que roda a seguir (nulo = chegou ao fim). */
    nodeId: text(),
    nextRunAt: timestamp({ withTimezone: true }).notNull(),
    /** Fim da espera do passo atual (nulo = ainda não começou a esperar). */
    waitUntil: timestamp({ withTimezone: true }),
    /** Tentativas do passo atual (webhook). */
    attempts: integer().notNull().default(0),
    /** "uma vez" = 'once'; "toda vez" = a ocorrência do gatilho. Garante que a mesma entrada não duplica. */
    dedupeKey: text().notNull(),
    triggerData: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    exitReason: text(),
    error: text(),
    claimedAt: timestamp({ withTimezone: true }),
    enteredAt: timestamp({ withTimezone: true }).notNull(),
    finishedAt: timestamp({ withTimezone: true }),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('journeys_dedupe_idx').on(table.automationId, table.contactId, table.dedupeKey),
    uniqueIndex('journeys_active_idx')
      .on(table.automationId, table.contactId)
      .where(sql`status = 'active'`),
    index('journeys_due_idx').on(table.status, table.nextRunAt),
    index('journeys_contact_idx').on(table.contactId),
    index('journeys_automation_idx').on(table.automationId, table.status),
  ],
);

export type JourneyStepOutcome = 'completed' | 'skipped' | 'error';

/** Histórico por passo (as estatísticas da automação saem daqui). */
export const journeySteps = pgTable(
  'journey_steps',
  {
    id: uuid().primaryKey(),
    journeyId: uuid()
      .notNull()
      .references(() => journeys.id, { onDelete: 'cascade' }),
    automationId: uuid().notNull(),
    nodeId: text().notNull(),
    nodeType: text().notNull(),
    outcome: text().$type<JourneyStepOutcome>().notNull(),
    /** Saída escolhida numa ramificação (sim/não, variação, status na lista). */
    branch: text(),
    detail: jsonb().$type<Record<string, unknown>>(),
    occurredAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index('journey_steps_journey_idx').on(table.journeyId, table.occurredAt),
    index('journey_steps_node_idx').on(table.automationId, table.nodeId),
  ],
);

// ---------------------------------------------------------------------------------------------
// IA (seção 5.15): configuração por workspace, confirmações em duas etapas, conversas do
// assistente, registro de uso e o servidor de autorização OAuth do MCP.

/** IA por workspace: pode ser desligada (LGPD) e guarda a chave própria do cliente (BYOK), cifrada. */
export const aiSettings = pgTable('ai_settings', {
  workspaceId: uuid()
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  enabled: boolean().notNull().default(true),
  /** `anthropic`, `openai`, `gemini` ou `openai_compatible`; nulo = sem chave cadastrada. */
  provider: text(),
  model: text(),
  apiKeyEnc: text(),
  /** Últimos caracteres da chave, para reconhecer no console. */
  apiKeyHint: text(),
  /** URL base de provedor compatível com OpenAI (validada contra SSRF). */
  baseUrl: text(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Ação sensível preparada pela IA e à espera de confirmação: token de uso único (só o hash fica
 * aqui), curta validade, presa à ação, aos dados e a quem preparou.
 */
export const aiConfirmations = pgTable(
  'ai_confirmations',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    action: text().notNull(),
    input: jsonb().$type<Record<string, unknown>>().notNull(),
    summary: text().notNull(),
    tokenHash: text().notNull().unique(),
    actorKind: text().notNull(),
    actorId: uuid().notNull(),
    channel: text().notNull(),
    conversationId: uuid(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    usedAt: timestamp({ withTimezone: true }),
    result: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ai_confirmations_workspace_idx').on(table.workspaceId, table.createdAt)],
);

export const aiConversations = pgTable(
  'ai_conversations',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ai_conversations_user_idx').on(table.workspaceId, table.userId, table.updatedAt)],
);

/**
 * Mensagens do assistente. `content` é o formato neutro (texto, chamadas e resultados de
 * ferramentas, cartões de confirmação); `native` guarda a resposta do provedor como veio, para
 * reenviar sem alteração (blocos de raciocínio da Claude, itens da OpenAI, passos do Gemini).
 */
export const aiMessages = pgTable(
  'ai_messages',
  {
    id: uuid().primaryKey(),
    conversationId: uuid()
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    role: text().notNull(),
    content: jsonb().$type<unknown[]>().notNull(),
    native: jsonb().$type<unknown>(),
    provider: text(),
    model: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ai_messages_conversation_idx').on(table.conversationId, table.id)],
);

/** Uma linha por chamada ao provedor ou ferramenta do MCP: tokens (custo) e acompanhamento de abuso. */
export const aiCalls = pgTable(
  'ai_calls',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channel: text().notNull(),
    provider: text(),
    model: text(),
    tool: text(),
    client: text(),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    cacheReadTokens: integer().notNull().default(0),
    cacheWriteTokens: integer().notNull().default(0),
    ok: boolean().notNull().default(true),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ai_calls_workspace_idx').on(table.workspaceId, table.createdAt)],
);

/** Clientes OAuth do MCP: registro dinâmico (RFC 7591) ou documento de metadados (client_id = URL). */
export const oauthClients = pgTable('oauth_clients', {
  id: uuid().primaryKey(),
  clientId: text().notNull().unique(),
  name: text().notNull(),
  redirectUris: text().array().notNull(),
  /** Preenchido quando o client_id é a URL de um documento de metadados. */
  metadataUrl: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  refreshedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const oauthCodes = pgTable('oauth_codes', {
  codeHash: text().primaryKey(),
  clientId: text().notNull(),
  userId: uuid()
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  permissions: text().array().notNull(),
  redirectUri: text().notNull(),
  codeChallenge: text().notNull(),
  resource: text().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  usedAt: timestamp({ withTimezone: true }),
});

/** Acesso concedido a um cliente de IA: token de acesso curto e refresh com rotação (só hashes). */
export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: uuid().primaryKey(),
    clientId: text().notNull(),
    clientName: text().notNull(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    permissions: text().array().notNull(),
    resource: text().notNull(),
    accessHash: text().notNull().unique(),
    accessExpiresAt: timestamp({ withTimezone: true }).notNull(),
    refreshHash: text().notNull().unique(),
    refreshExpiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('oauth_grants_user_idx').on(table.userId, table.workspaceId)],
);

// ---------------------------------------------------------------------------------------------
// Webhooks de saída (seção 5.12)

export type WebhookEndpointStatus = 'active' | 'disabled';

export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    url: text().notNull(),
    description: text(),
    events: text().array().notNull(),
    /** Filtro opcional: só eventos de contatos desta lista (ou deste segmento). Sem FK: lista apagada = nada passa. */
    listId: uuid(),
    segmentId: uuid(),
    secretEnc: text().notNull(),
    status: text().$type<WebhookEndpointStatus>().notNull().default('active'),
    /** `gone` (410), `failures` (falhas sustentadas) ou `manual`. */
    disabledReason: text(),
    disabledAt: timestamp({ withTimezone: true }),
    consecutiveFailures: integer().notNull().default(0),
    failingSince: timestamp({ withTimezone: true }),
    lastSuccessAt: timestamp({ withTimezone: true }),
    lastFailureAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('webhook_endpoints_workspace_idx').on(table.workspaceId, table.status)],
);

export type WebhookDeliveryStatus = 'pending' | 'sending' | 'succeeded' | 'failed' | 'canceled';

/** Fila de saída (outbox): gravada na mesma transação do evento; um worker reivindica (SKIP LOCKED) e entrega. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid().notNull(),
    endpointId: uuid()
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
    eventId: uuid().notNull(),
    eventType: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    status: text().$type<WebhookDeliveryStatus>().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true }).notNull(),
    lockedUntil: timestamp({ withTimezone: true }),
    lastAttemptAt: timestamp({ withTimezone: true }),
    responseStatus: integer(),
    responseBody: text(),
    error: text(),
    durationMs: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    index('webhook_deliveries_due_idx').on(table.status, table.nextAttemptAt),
    index('webhook_deliveries_endpoint_idx').on(table.endpointId, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------------------------
// Arquivos (seção 5.13)

export type FileStatus = 'pending' | 'ready';

export const files = pgTable(
  'files',
  {
    id: uuid().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Chave no bucket (prefixo do workspace + id + nome saneado). */
    objectKey: text().notNull().unique(),
    name: text().notNull(),
    contentType: text().notNull(),
    sizeBytes: bigint({ mode: 'number' }).notNull(),
    status: text().$type<FileStatus>().notNull().default('pending'),
    createdBy: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('files_workspace_idx').on(table.workspaceId, table.status, table.createdAt)],
);
