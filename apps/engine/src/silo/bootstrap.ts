/**
 * `POST /internal/bootstrap` (seção 3.3, passo 5): grava a identidade e os limites do silo e cria o
 * owner. Idempotente: repetir para o mesmo tenant e o mesmo owner não duplica nada; se o owner ainda
 * não ativou a conta, um novo link de ativação substitui o anterior.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { BootstrapBody, BootstrapResponse } from '@argos/shared/internal-api';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { siloSettings, users, userTokens } from '../db/schema.ts';

export const ACTIVATION_TTL_DAYS = 7;

export class SiloService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #publicUrl: string;

  constructor(db: Database, clock: Clock, publicUrl: string) {
    this.#db = db;
    this.#clock = clock;
    this.#publicUrl = publicUrl.replace(/\/+$/, '');
  }

  async bootstrap(body: BootstrapBody): Promise<BootstrapResponse> {
    const now = this.#clock.now();
    const ownerEmail = body.owner.email.trim().toLowerCase();

    return this.#db.transaction(async (tx) => {
      // Serializa bootstraps concorrentes (o master pode repetir a chamada).
      await tx.execute('SELECT pg_advisory_xact_lock(7120101)');
      const existingSettings = await tx.query.siloSettings.findFirst();
      if (existingSettings && existingSettings.tenantId !== body.tenant.id) {
        throw problems.conflict('Este silo já pertence a outro cliente.');
      }
      await tx
        .insert(siloSettings)
        .values({
          id: 1,
          tenantId: body.tenant.id,
          slug: body.tenant.slug,
          displayName: body.tenant.display_name,
          settings: body.settings,
        })
        .onConflictDoUpdate({
          target: siloSettings.id,
          set: { displayName: body.tenant.display_name, settings: body.settings, updatedAt: now },
        });

      let owner = await tx.query.users.findFirst({ where: eq(users.role, 'owner') });
      if (owner && owner.email !== ownerEmail) {
        throw problems.conflict('O silo já tem um owner com outro email.');
      }
      const alreadyBootstrapped = existingSettings !== undefined && owner !== undefined;
      if (!owner) {
        [owner] = await tx
          .insert(users)
          .values({ id: uuidv7(), email: ownerEmail, name: body.owner.name, role: 'owner' })
          .returning();
      }
      if (!owner) throw new Error('falha ao criar o owner');

      if (owner.activatedAt) {
        return { owner_user_id: owner.id, activation_url: `${this.#publicUrl}/login`, already_bootstrapped: true };
      }

      await tx
        .update(userTokens)
        .set({ usedAt: now })
        .where(and(eq(userTokens.userId, owner.id), eq(userTokens.purpose, 'activation'), isNull(userTokens.usedAt)));
      const token = generateToken();
      await tx.insert(userTokens).values({
        id: uuidv7(),
        userId: owner.id,
        purpose: 'activation',
        tokenHash: hashToken(token),
        expiresAt: new Date(now.getTime() + ACTIVATION_TTL_DAYS * 86_400_000),
      });
      // O token vai no fragmento (#), que o navegador não envia ao servidor nem grava em logs de acesso.
      return {
        owner_user_id: owner.id,
        activation_url: `${this.#publicUrl}/activate#token=${token}`,
        already_bootstrapped: alreadyBootstrapped,
      };
    });
  }
}
