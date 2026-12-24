/**
 * Identidade e estado do silo, comandados pelo master pela API interna:
 * - `POST /internal/bootstrap` (seção 3.3, passo 5): grava a identidade e os limites e cria o owner
 *   e o primeiro workspace.
 *   Idempotente: repetir para o mesmo tenant e o mesmo owner não duplica nada; se o owner ainda não
 *   ativou a conta, um novo link de ativação substitui o anterior.
 * - `PUT /internal/limits`: limites e recursos do plano (troca de plano, edição do plano).
 * - `POST /internal/suspend` e `/internal/resume` (seção 4.4): tela de bloqueio, API 402, envios parados.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { BootstrapBody, BootstrapResponse, LimitsBody, ResumeBody, SuspendBody } from '@argos/shared/internal-api';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { recordAudit } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import { serializeContact } from '../contacts/service.ts';
import type { Database } from '../db/client.ts';
import {
  contacts,
  customFields,
  lists,
  siloSettings,
  subscriptions,
  users,
  userTokens,
  workspaces,
  type SiloSuspension,
} from '../db/schema.ts';

export const ACTIVATION_TTL_DAYS = 7;
const EXPORT_PAGE = 1000;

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

  /** Identidade da conta para o console. */
  async account(): Promise<{ slug: string; display_name: string } | null> {
    const row = await this.#db.query.siloSettings.findFirst({ columns: { slug: true, displayName: true } });
    return row ? { slug: row.slug, display_name: row.displayName } : null;
  }

  /**
   * Exportação de todos os dados da conta pelo owner (LGPD), em JSON transmitido aos poucos (a base
   * pode ter centenas de milhares de contatos). Disponível mesmo com a conta suspensa.
   */
  async *exportStream(actor: Actor): AsyncGenerator<string> {
    const db = this.#db;
    await recordAudit(db, actor, { action: 'account.data_export', workspaceId: null });
    const settings = await db.query.siloSettings.findFirst();
    const people = await db.query.users.findMany({
      columns: { id: true, email: true, name: true, role: true, activatedAt: true, disabledAt: true, createdAt: true },
    });
    yield `{"exported_at":${JSON.stringify(this.#clock.now().toISOString())}`;
    yield `,"account":${JSON.stringify(
      settings ? { tenant_id: settings.tenantId, slug: settings.slug, display_name: settings.displayName } : null,
    )}`;
    yield `,"plan":${JSON.stringify(settings?.settings.plan ?? null)}`;
    yield `,"users":${JSON.stringify(
      people.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        activated_at: u.activatedAt?.toISOString() ?? null,
        disabled_at: u.disabledAt?.toISOString() ?? null,
        created_at: u.createdAt.toISOString(),
      })),
    )}`;
    yield ',"workspaces":[';
    const allWorkspaces = await db.select().from(workspaces).orderBy(asc(workspaces.createdAt));
    for (const [wi, workspace] of allWorkspaces.entries()) {
      const wsLists = await db.select().from(lists).where(eq(lists.workspaceId, workspace.id));
      const fields = await db.select().from(customFields).where(eq(customFields.workspaceId, workspace.id));
      yield `${wi > 0 ? ',' : ''}{"id":${JSON.stringify(workspace.id)},"name":${JSON.stringify(workspace.name)}`;
      yield `,"lists":${JSON.stringify(wsLists.map((l) => ({ id: l.id, name: l.name, visibility: l.visibility, double_opt_in: l.doubleOptIn })))}`;
      yield `,"custom_fields":${JSON.stringify(fields.map((f) => ({ key: f.key, label: f.label, type: f.type })))}`;
      yield ',"contacts":[';
      let cursor: string | null = null;
      let firstContact = true;
      for (;;) {
        const page: (typeof contacts.$inferSelect)[] = await db
          .select()
          .from(contacts)
          .where(and(eq(contacts.workspaceId, workspace.id), ...(cursor ? [gt(contacts.id, cursor)] : [])))
          .orderBy(asc(contacts.id))
          .limit(EXPORT_PAGE);
        if (page.length === 0) break;
        const subs = await db
          .select({ contactId: subscriptions.contactId, listId: subscriptions.listId, status: subscriptions.status })
          .from(subscriptions)
          .where(
            inArray(
              subscriptions.contactId,
              page.map((c) => c.id),
            ),
          );
        const chunk = page
          .map((c) =>
            JSON.stringify({
              ...serializeContact(c),
              subscriptions: subs
                .filter((s) => s.contactId === c.id)
                .map((s) => ({ list_id: s.listId, status: s.status })),
            }),
          )
          .join(',');
        yield `${firstContact ? '' : ','}${chunk}`;
        firstContact = false;
        cursor = page.at(-1)?.id ?? null;
        if (page.length < EXPORT_PAGE) break;
      }
      yield ']}';
    }
    yield ']}';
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

      // Todo silo nasce com um workspace (seção 5.1).
      const [anyWorkspace] = await tx.select({ id: workspaces.id }).from(workspaces).limit(1);
      if (!anyWorkspace) {
        await tx.insert(workspaces).values({ id: uuidv7(), name: 'Principal', createdAt: now, updatedAt: now });
      }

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
