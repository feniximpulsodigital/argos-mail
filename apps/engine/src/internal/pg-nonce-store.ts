import type { NonceStore } from '@argos/shared/internal-api';
import { lt } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { internalRequestNonces } from '../db/schema.ts';

/** Nonces da API interna guardados no Postgres do silo (sobrevive a reinícios do processo). */
export class PgNonceStore implements NonceStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async remember(nonce: string, expiresAt: Date): Promise<boolean> {
    const inserted = await this.#db
      .insert(internalRequestNonces)
      .values({ nonce, expiresAt })
      .onConflictDoNothing()
      .returning({ nonce: internalRequestNonces.nonce });
    return inserted.length === 1;
  }

  /** Apaga nonces que já não poderiam ser reaproveitados (fora da janela de 5 minutos). */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const deleted = await this.#db
      .delete(internalRequestNonces)
      .where(lt(internalRequestNonces.expiresAt, now))
      .returning({ nonce: internalRequestNonces.nonce });
    return deleted.length;
  }
}
