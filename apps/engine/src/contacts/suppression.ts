/**
 * Memória de supressão (seção 5.2 e 5.3): descadastros, bounces e reclamações guardados como HMAC
 * do email, que sobrevive à exclusão do contato. Uma reimportação do mesmo email volta descadastrada
 * nas listas de onde saiu e bloqueada em todas se houve bounce ou reclamação.
 */
import { uuidv7 } from '@argos/shared/ids';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { DbExecutor } from '../db/client.ts';
import { suppressions } from '../db/schema.ts';
import type { SiloKeys } from '../security/keys.ts';

export type SuppressionReason = 'unsubscribed' | 'bounced' | 'complained';

export interface SuppressionState {
  /** Bounce ou reclamação: vale para todas as listas. */
  global: SuppressionReason | null;
  /** Listas de onde o email se descadastrou. */
  lists: Set<string>;
}

export class Suppressions {
  readonly #keys: SiloKeys;

  constructor(keys: SiloKeys) {
    this.#keys = keys;
  }

  hash(email: string): string {
    return this.#keys.emailHash(email);
  }

  async record(db: DbExecutor, workspaceId: string, email: string, listId: string | null, reason: SuppressionReason) {
    await db
      .insert(suppressions)
      .values({ id: uuidv7(), workspaceId, emailHash: this.hash(email), listId, reason })
      .onConflictDoNothing();
  }

  /** Remove a supressão de uma lista (reinscrição explícita) e, se pedido, a global. */
  async clear(db: DbExecutor, workspaceId: string, email: string, listId: string, includeGlobal: boolean) {
    const hash = this.hash(email);
    await db
      .delete(suppressions)
      .where(
        and(
          eq(suppressions.workspaceId, workspaceId),
          eq(suppressions.emailHash, hash),
          includeGlobal
            ? or(eq(suppressions.listId, listId), isNull(suppressions.listId))
            : eq(suppressions.listId, listId),
        ),
      );
  }

  async stateFor(db: DbExecutor, workspaceId: string, email: string): Promise<SuppressionState> {
    return (
      (await this.stateForMany(db, workspaceId, [email])).get(email.trim().toLowerCase()) ?? {
        global: null,
        lists: new Set(),
      }
    );
  }

  /** Estado de vários emails de uma vez (importação em lote). Chave do mapa: email normalizado. */
  async stateForMany(
    db: DbExecutor,
    workspaceId: string,
    emails: readonly string[],
  ): Promise<Map<string, SuppressionState>> {
    const byHash = new Map<string, string>();
    for (const email of emails) byHash.set(this.hash(email), email.trim().toLowerCase());
    const result = new Map<string, SuppressionState>();
    if (byHash.size === 0) return result;
    const rows = await db
      .select({ hash: suppressions.emailHash, listId: suppressions.listId, reason: suppressions.reason })
      .from(suppressions)
      .where(and(eq(suppressions.workspaceId, workspaceId), inArray(suppressions.emailHash, [...byHash.keys()])));
    for (const row of rows) {
      const email = byHash.get(row.hash);
      if (!email) continue;
      const state = result.get(email) ?? { global: null, lists: new Set<string>() };
      if (row.listId === null) {
        // Reclamação pesa mais que bounce.
        if (state.global !== 'complained') state.global = row.reason;
      } else {
        state.lists.add(row.listId);
      }
      result.set(email, state);
    }
    return result;
  }
}
