/**
 * Identidade e estado do silo, comandados pelo master pela API interna:
 * - `POST /internal/bootstrap` (seção 3.3, passo 5): grava a identidade e os limites e cria o owner.
 *   Idempotente: repetir para o mesmo tenant e o mesmo owner não duplica nada; se o owner ainda não
 *   ativou a conta, um novo link de ativação substitui o anterior.
 * - `PUT /internal/limits`: limites e recursos do plano (troca de plano, edição do plano).
 * - `POST /internal/suspend` e `/internal/resume` (seção 4.4): tela de bloqueio, API 402, envios parados.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { BootstrapBody, BootstrapResponse, LimitsBody, ResumeBody, SuspendBody } from '@argos/shared/internal-api';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { siloSettings, users, userTokens, type SiloSuspension } from '../db/schema.ts';

export const ACTIVATION_TTL_DAYS = 7;

/** A suspensão é lida a cada requisição da API; um cache curto evita uma consulta por chamada. */
const SUSPENSION_CACHE_MS = 5_000;

export class SiloService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #publicUrl: string;
  #suspensionCache: { at: number; value: SiloSuspension | null } | null = null;

  constructor(db: Database, clock: Clock, publicUrl: string) {
    this.#db = db;
    this.#clock = clock;
    this.#publicUrl = publicUrl.replace(/\/+$/, '');
  }

  /** Suspensão atual (nula = conta liberada). */
  async suspension(): Promise<SiloSuspension | null> {
    const now = this.#clock.now().getTime();
    if (this.#suspensionCache && now - this.#suspensionCache.at < SUSPENSION_CACHE_MS)
      return this.#suspensionCache.value;
    const row = await this.#db.query.siloSettings.findFirst({ columns: { suspension: true } });
    const value = row?.suspension ?? null;
    this.#suspensionCache = { at: now, value };
    return value;
  }

  async #requireBootstrapped(): Promise<void> {
    const row = await this.#db.query.siloSettings.findFirst({ columns: { id: true } });
    if (!row) throw problems.conflict('O silo ainda não recebeu o bootstrap.');
  }

  /** Bloqueia a conta. Repetir atualiza a fatura em aberto sem mudar o início da suspensão. */
  async suspend(body: SuspendBody): Promise<void> {
    await this.#requireBootstrapped();
    const current = await this.#db.query.siloSettings.findFirst({ columns: { suspension: true } });
    const suspension: SiloSuspension = {
      reason: body.reason,
      since: current?.suspension?.since ?? this.#clock.now().toISOString(),
      open_invoice: body.open_invoice ?? null,
    };
    await this.#db.update(siloSettings).set({ suspension, updatedAt: this.#clock.now() });
    this.#suspensionCache = null;
  }

  async resume(_body: ResumeBody): Promise<void> {
    await this.#requireBootstrapped();
    await this.#db.update(siloSettings).set({ suspension: null, updatedAt: this.#clock.now() });
    this.#suspensionCache = null;
  }

  async updateLimits(body: LimitsBody): Promise<void> {
    await this.#requireBootstrapped();
    await this.#db.update(siloSettings).set({ settings: body, updatedAt: this.#clock.now() });
  }

  async limits(): Promise<LimitsBody | null> {
    const row = await this.#db.query.siloSettings.findFirst({ columns: { settings: true } });
    return row?.settings ?? null;
  }

  /** Dados do silo para exportação pelo owner (LGPD), disponível mesmo com a conta suspensa. */
  async exportData() {
    const settings = await this.#db.query.siloSettings.findFirst();
    const members = await this.#db.query.users.findMany({
      columns: { id: true, email: true, name: true, role: true, activatedAt: true, disabledAt: true, createdAt: true },
    });
    return {
      exported_at: this.#clock.now().toISOString(),
      account: settings
        ? { tenant_id: settings.tenantId, slug: settings.slug, display_name: settings.displayName }
        : null,
      plan: settings?.settings.plan ?? null,
      users: members.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        activated_at: u.activatedAt?.toISOString() ?? null,
        disabled_at: u.disabledAt?.toISOString() ?? null,
        created_at: u.createdAt.toISOString(),
      })),
    };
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
