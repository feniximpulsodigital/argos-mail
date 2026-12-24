/**
 * Workspaces e membros (seção 5.1). Um silo tem 1 ou mais workspaces, até o limite do plano;
 * contatos, listas, templates e integrações pertencem ao workspace. O owner administra tudo; o
 * membro entra só nos workspaces em que foi incluído, com as permissões dadas em cada um.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requireOwner } from '../access/audit.ts';
import { permissionListSchema, type Actor, type Permission } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { sessions, siloSettings, users, userTokens, workspaceMembers, workspaces } from '../db/schema.ts';
import { systemEmails, type SystemMailer } from '../mail/system-mail.ts';
import type { SiloKeys } from '../security/keys.ts';
import type { UsageService } from '../usage/service.ts';

export const INVITE_TTL_DAYS = 7;

export const workspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  audit_retention_days: z.int().min(30).max(3650).optional(),
});

export const workspaceSettingsSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  audit_retention_days: z.int().min(30).max(3650).optional(),
  /** Turnstile do formulário público: chave do site (pública) e segredo (cifrado; vazio remove). */
  turnstile_site_key: z.string().trim().max(200).nullable().optional(),
  turnstile_secret: z.string().trim().max(200).nullable().optional(),
  /** Rastreamento (seção 5.9). */
  track_opens: z.boolean().optional(),
  track_clicks: z.boolean().optional(),
  track_without_consent: z.boolean().optional(),
  /** Domínio de rastreamento próprio (CNAME para o console); vazio remove. */
  tracking_domain: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .regex(/^$|^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Domínio inválido.')
    .nullable()
    .optional(),
});

const membershipSchema = z.object({ workspace_id: z.uuid(), permissions: permissionListSchema });

export const inviteSchema = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase()),
  name: z.string().trim().min(1).max(120),
  workspaces: z.array(membershipSchema).min(1).max(100),
});

export const memberUpdateSchema = z.object({ workspaces: z.array(membershipSchema).max(100) });

export interface WorkspacesDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  mailer: SystemMailer;
  usage: UsageService;
  publicUrl: string;
}

type WorkspaceRow = typeof workspaces.$inferSelect;

function serializeWorkspace(row: WorkspaceRow) {
  return {
    id: row.id,
    name: row.name,
    audit_retention_days: row.auditRetentionDays,
    turnstile_site_key: row.turnstileSiteKey,
    turnstile_configured: row.turnstileSecretEnc !== null,
    track_opens: row.trackOpens,
    track_clicks: row.trackClicks,
    track_without_consent: row.trackWithoutConsent,
    tracking_domain: row.trackingDomain,
    created_at: row.createdAt.toISOString(),
  };
}

export class WorkspacesService {
  readonly #deps: WorkspacesDeps;

  constructor(deps: WorkspacesDeps) {
    this.#deps = deps;
  }

  /** Workspaces que o usuário pode abrir (owner: todos). */
  async listFor(user: { id: string; role: 'owner' | 'member' }) {
    const { db } = this.#deps;
    if (user.role === 'owner') {
      const rows = await db.select().from(workspaces).orderBy(asc(workspaces.createdAt));
      return rows.map((row) => ({ ...serializeWorkspace(row), permissions: null }));
    }
    const rows = await db
      .select({ workspace: workspaces, permissions: workspaceMembers.permissions })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, user.id))
      .orderBy(asc(workspaces.createdAt));
    return rows.map((row) => ({ ...serializeWorkspace(row.workspace), permissions: row.permissions }));
  }

  /** Permissões do usuário no workspace (null = não é membro). */
  async membership(userId: string, workspaceId: string): Promise<Permission[] | null> {
    const [row] = await this.#deps.db
      .select({ permissions: workspaceMembers.permissions })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId)));
    return row ? (row.permissions as Permission[]) : null;
  }

  async exists(workspaceId: string): Promise<boolean> {
    const [row] = await this.#deps.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return row !== undefined;
  }

  async get(workspaceId: string): Promise<WorkspaceRow> {
    const [row] = await this.#deps.db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!row) throw problems.notFound('Workspace não encontrado.');
    return row;
  }

  async create(actor: Actor, input: z.infer<typeof workspaceInputSchema>) {
    const { db, clock, usage } = this.#deps;
    await requireOwner(db, actor, { action: 'workspaces.create', workspaceId: null });
    const id = uuidv7();
    const row = await db.transaction(async (tx) => {
      await tx.execute('SELECT pg_advisory_xact_lock(7120201)');
      await usage.ensureCapacity('workspaces', 1, tx);
      const [created] = await tx
        .insert(workspaces)
        .values({
          id,
          name: input.name,
          ...(input.audit_retention_days ? { auditRetentionDays: input.audit_retention_days } : {}),
          createdAt: clock.now(),
          updatedAt: clock.now(),
        })
        .returning();
      await recordAudit(tx, actor, {
        action: 'workspaces.create',
        workspaceId: id,
        targetType: 'workspace',
        targetId: id,
        details: { name: input.name },
      });
      return created;
    });
    if (!row) throw new Error('falha ao criar o workspace');
    return serializeWorkspace(row);
  }

  async update(actor: Actor, workspaceId: string, input: z.infer<typeof workspaceSettingsSchema>) {
    const { db, clock, keys } = this.#deps;
    await requireOwner(db, actor, {
      action: 'workspaces.update',
      workspaceId,
      targetType: 'workspace',
      targetId: workspaceId,
    });
    await this.get(workspaceId);
    const secret = input.turnstile_secret;
    const [row] = await db
      .update(workspaces)
      .set({
        ...(input.name ? { name: input.name } : {}),
        ...(input.audit_retention_days ? { auditRetentionDays: input.audit_retention_days } : {}),
        ...(input.turnstile_site_key !== undefined
          ? { turnstileSiteKey: input.turnstile_site_key === '' ? null : input.turnstile_site_key }
          : {}),
        ...(secret !== undefined ? { turnstileSecretEnc: secret ? keys.secretBox.encrypt(secret) : null } : {}),
        ...(input.track_opens !== undefined ? { trackOpens: input.track_opens } : {}),
        ...(input.track_clicks !== undefined ? { trackClicks: input.track_clicks } : {}),
        ...(input.track_without_consent !== undefined ? { trackWithoutConsent: input.track_without_consent } : {}),
        ...(input.tracking_domain !== undefined
          ? { trackingDomain: input.tracking_domain === '' ? null : input.tracking_domain }
          : {}),
        updatedAt: clock.now(),
      })
      .where(eq(workspaces.id, workspaceId))
      .returning();
    await recordAudit(db, actor, {
      action: 'workspaces.update',
      workspaceId,
      targetType: 'workspace',
      targetId: workspaceId,
      details: {
        ...(input.name ? { name: input.name } : {}),
        ...(input.audit_retention_days ? { audit_retention_days: input.audit_retention_days } : {}),
        ...(input.turnstile_site_key !== undefined || secret !== undefined ? { turnstile: 'alterado' } : {}),
        ...(input.track_opens !== undefined ? { track_opens: input.track_opens } : {}),
        ...(input.track_clicks !== undefined ? { track_clicks: input.track_clicks } : {}),
        ...(input.track_without_consent !== undefined ? { track_without_consent: input.track_without_consent } : {}),
        ...(input.tracking_domain !== undefined ? { tracking_domain: input.tracking_domain } : {}),
      },
    });
    if (!row) throw problems.notFound('Workspace não encontrado.');
    return serializeWorkspace(row);
  }

  // --- Membros -------------------------------------------------------------------------------

  async listMembers(actor: Actor) {
    const { db } = this.#deps;
    await requireOwner(db, actor, { action: 'members.list', workspaceId: null });
    const people = await db.select().from(users).orderBy(asc(users.createdAt));
    const memberships = await db.select().from(workspaceMembers);
    return people.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      activated: u.activatedAt !== null,
      disabled: u.disabledAt !== null,
      totp_enabled: u.totpEnabledAt !== null,
      workspaces: memberships
        .filter((m) => m.userId === u.id)
        .map((m) => ({ workspace_id: m.workspaceId, permissions: m.permissions })),
      created_at: u.createdAt.toISOString(),
    }));
  }

  async #assertWorkspaces(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const found = await this.#deps.db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, ids));
    if (found.length !== new Set(ids).size) throw problems.unprocessable('Workspace inexistente na lista.');
  }

  /** Convida um membro: cria o usuário e manda o link para definir a senha (7 dias). */
  async invite(actor: Actor, input: z.infer<typeof inviteSchema>) {
    const { db, clock, usage, mailer, publicUrl } = this.#deps;
    await requireOwner(db, actor, { action: 'members.invite', workspaceId: null, details: { email: input.email } });
    await this.#assertWorkspaces(input.workspaces.map((w) => w.workspace_id));
    const now = clock.now();
    const token = generateToken();
    const userId = uuidv7();
    await db.transaction(async (tx) => {
      await tx.execute('SELECT pg_advisory_xact_lock(7120202)');
      const existing = await tx.query.users.findFirst({ where: eq(users.email, input.email) });
      if (existing) throw problems.conflict('Já existe um usuário com este email.');
      await usage.ensureCapacity('members', 1, tx);
      await tx
        .insert(users)
        .values({ id: userId, email: input.email, name: input.name, role: 'member', createdAt: now });
      await tx
        .insert(workspaceMembers)
        .values(input.workspaces.map((w) => ({ workspaceId: w.workspace_id, userId, permissions: w.permissions })));
      await tx.insert(userTokens).values({
        id: uuidv7(),
        userId,
        purpose: 'activation',
        tokenHash: hashToken(token),
        expiresAt: new Date(now.getTime() + INVITE_TTL_DAYS * 86_400_000),
      });
      await recordAudit(tx, actor, {
        action: 'members.invite',
        workspaceId: null,
        targetType: 'user',
        targetId: userId,
        details: { email: input.email, workspaces: input.workspaces },
      });
    });
    const account = await db.query.siloSettings.findFirst({ columns: { displayName: true } });
    const url = `${publicUrl}/activate#token=${token}`;
    await mailer.send(
      systemEmails.invite(input.email, {
        inviter: actor.kind === 'user' ? actor.name : 'O owner',
        account: account?.displayName ?? 'Argos Mail',
        url,
      }),
    );
    return { id: userId, email: input.email };
  }

  async updateMember(actor: Actor, userId: string, input: z.infer<typeof memberUpdateSchema>) {
    const { db } = this.#deps;
    await requireOwner(db, actor, {
      action: 'members.update',
      workspaceId: null,
      targetType: 'user',
      targetId: userId,
    });
    const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!user) throw problems.notFound('Membro não encontrado.');
    if (user.role === 'owner') throw problems.conflict('O owner tem acesso total; não há permissões para editar.');
    await this.#assertWorkspaces(input.workspaces.map((w) => w.workspace_id));
    await db.transaction(async (tx) => {
      await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId));
      if (input.workspaces.length > 0) {
        await tx
          .insert(workspaceMembers)
          .values(input.workspaces.map((w) => ({ workspaceId: w.workspace_id, userId, permissions: w.permissions })));
      }
      await recordAudit(tx, actor, {
        action: 'members.update',
        workspaceId: null,
        targetType: 'user',
        targetId: userId,
        details: { workspaces: input.workspaces },
      });
    });
  }

  /** Desativa o membro e derruba as sessões dele na hora. */
  async disableMember(actor: Actor, userId: string) {
    const { db, clock } = this.#deps;
    await requireOwner(db, actor, {
      action: 'members.disable',
      workspaceId: null,
      targetType: 'user',
      targetId: userId,
    });
    const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!user) throw problems.notFound('Membro não encontrado.');
    if (user.role === 'owner') throw problems.conflict('O owner não pode ser desativado.');
    const now = clock.now();
    await db.transaction(async (tx) => {
      await tx.update(users).set({ disabledAt: now }).where(eq(users.id, userId));
      await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
      await recordAudit(tx, actor, {
        action: 'members.disable',
        workspaceId: null,
        targetType: 'user',
        targetId: userId,
      });
    });
  }

  async setRequireTotp(actor: Actor, value: boolean) {
    const { db, clock } = this.#deps;
    await requireOwner(db, actor, { action: 'security.require_totp', workspaceId: null, details: { value } });
    await db.update(siloSettings).set({ requireTotp: value, updatedAt: clock.now() });
    await recordAudit(db, actor, { action: 'security.require_totp', workspaceId: null, details: { value } });
  }
}
