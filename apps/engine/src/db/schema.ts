import type { LimitsBody, OpenInvoice } from '@argos/shared/internal-api';
import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgEnum, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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
// Identidade do silo e acesso ao console (mínimo da Fase 2; papéis e permissões granulares na Fase 4)

/** Suspensão por falta de pagamento, aplicada pelo master (`POST /internal/suspend`, seção 4.4). */
export interface SiloSuspension {
  reason: string;
  since: string;
  open_invoice: OpenInvoice | null;
}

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
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Tokens de uso único (ativação de conta); só o hash fica no banco. */
export const userTokens = pgTable(
  'user_tokens',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text().$type<'activation'>().notNull(),
    tokenHash: text().notNull().unique(),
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
    ip: text(),
    userAgent: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('sessions_user_idx').on(table.userId)],
);
