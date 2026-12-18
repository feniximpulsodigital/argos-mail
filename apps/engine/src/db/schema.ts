import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Nonces já usados na API interna (anti-replay, ADR-0005). Linhas expiradas são apagadas periodicamente. */
export const internalRequestNonces = pgTable(
  'internal_request_nonces',
  {
    nonce: text().primaryKey(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [index('internal_request_nonces_expires_at_idx').on(table.expiresAt)],
);
