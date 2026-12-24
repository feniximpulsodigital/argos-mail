/**
 * Chaves de API por workspace (seção 5.1): escopo de permissões, data do último uso e revogação.
 * O segredo só aparece na criação; o banco guarda o hash. Formato: `am_<prefixo>_<segredo>`.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import { can, permissionListSchema, type Actor, type ApiKeyActor, type Permission } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { apiKeys } from '../db/schema.ts';

export const apiKeyInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  permissions: permissionListSchema.refine((list) => list.length > 0, 'Escolha ao menos uma permissão.'),
});

/** Atualiza "último uso" no máximo uma vez por minuto por chave. */
const LAST_USED_RESOLUTION_MS = 60_000;

export class ApiKeysService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', { action: 'api_keys.list' });
    const rows = await this.#db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.workspaceId, workspaceId))
      .orderBy(desc(apiKeys.createdAt));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      permissions: row.permissions,
      created_at: row.createdAt.toISOString(),
      last_used_at: row.lastUsedAt?.toISOString() ?? null,
      revoked_at: row.revokedAt?.toISOString() ?? null,
    }));
  }

  async create(actor: Actor, input: z.infer<typeof apiKeyInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', { action: 'api_keys.create' });
    // Ninguém cria uma chave com mais poder do que tem.
    const exceeding = input.permissions.filter((permission) => !can(actor, permission));
    if (exceeding.length > 0) {
      throw problems.forbidden(exceeding[0] ?? 'settings.write', 'A chave não pode ter permissões que você não tem.');
    }
    const prefix = generateToken(6).replace(/[-_]/g, 'x').slice(0, 8);
    const secret = `am_${prefix}_${generateToken(24)}`;
    const id = uuidv7();
    await this.#db.insert(apiKeys).values({
      id,
      workspaceId,
      name: input.name,
      prefix,
      secretHash: hashToken(secret),
      permissions: input.permissions,
      createdByUserId: actor.kind === 'user' ? actor.userId : null,
      createdAt: this.#clock.now(),
    });
    await recordAudit(this.#db, actor, {
      action: 'api_keys.create',
      targetType: 'api_key',
      targetId: id,
      details: { name: input.name, permissions: input.permissions },
    });
    return { id, name: input.name, prefix, permissions: input.permissions, secret };
  }

  async revoke(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', {
      action: 'api_keys.revoke',
      targetType: 'api_key',
      targetId: id,
    });
    const [row] = await this.#db
      .update(apiKeys)
      .set({ revokedAt: this.#clock.now() })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    if (!row) throw problems.notFound('Chave não encontrada ou já revogada.');
    await recordAudit(this.#db, actor, { action: 'api_keys.revoke', targetType: 'api_key', targetId: id });
  }

  /** Chave do cabeçalho `Authorization: Bearer ...` → ator (null = inválida ou revogada). */
  async resolve(secret: string, ip: string | null): Promise<ApiKeyActor | null> {
    if (!secret.startsWith('am_')) return null;
    const [row] = await this.#db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.secretHash, hashToken(secret)), isNull(apiKeys.revokedAt)));
    if (!row) return null;
    const now = this.#clock.now();
    if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
      await this.#db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, row.id));
    }
    return {
      kind: 'api_key',
      keyId: row.id,
      name: row.name,
      workspaceId: row.workspaceId,
      permissions: new Set(row.permissions as Permission[]),
      ip,
    };
  }
}
