/**
 * Audit log do silo (seção 5.1): quem, o quê, quando, IP e se foi permitido. Somente inclusão (trigger
 * no banco); tentativas negadas também ficam registradas. Ações do suporte da plataforma levam o
 * nome do operador, e o cliente vê isso no audit log dele (seção 3.5).
 */
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { Database, DbExecutor } from '../db/client.ts';
import { auditLog, workspaces } from '../db/schema.ts';
import { actorLabel, can, type Actor, type Permission } from './permissions.ts';

export interface AuditEntry {
  action: string;
  targetType?: string;
  targetId?: string;
  allowed?: boolean;
  details?: Record<string, unknown>;
  /** Workspace do registro; padrão: o do ator. */
  workspaceId?: string | null;
}

export async function recordAudit(db: DbExecutor, actor: Actor, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    id: uuidv7(),
    workspaceId: entry.workspaceId === undefined ? actor.workspaceId : entry.workspaceId,
    actorUserId: actor.kind === 'user' ? actor.userId : null,
    actorApiKeyId: actor.kind === 'api_key' ? actor.keyId : null,
    actorLabel: actorLabel(actor),
    impersonator: actor.kind === 'user' ? actor.impersonator : null,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    ip: actor.kind === 'user' || actor.kind === 'api_key' || actor.kind === 'public' ? actor.ip : null,
    allowed: entry.allowed ?? true,
    details: entry.details ?? null,
  });
}

/** Barra a ação sem a permissão (403 nomeando a permissão) e registra a tentativa negada. */
export async function requirePermission(
  db: DbExecutor,
  actor: Actor,
  permission: Permission,
  attempt: Omit<AuditEntry, 'allowed'>,
): Promise<void> {
  if (can(actor, permission)) return;
  await recordAudit(db, actor, { ...attempt, allowed: false, details: { ...attempt.details, permission } });
  throw problems.forbidden(permission, `Falta a permissão ${permission} para esta ação.`);
}

/** Só leitura não vai para o audit log (seria ruído); só a checagem. */
export function assertCan(actor: Actor, permission: Permission): void {
  if (!can(actor, permission)) throw problems.forbidden(permission, `Falta a permissão ${permission} para esta ação.`);
}

/** Ações administrativas do silo (workspaces, membros, segurança) são do owner. */
export async function requireOwner(db: DbExecutor, actor: Actor, attempt: Omit<AuditEntry, 'allowed'>): Promise<void> {
  if (actor.kind === 'system' || (actor.kind === 'user' && actor.role === 'owner')) return;
  await recordAudit(db, actor, { ...attempt, allowed: false, details: { ...attempt.details, permission: 'owner' } });
  throw problems.forbidden('owner', 'Só o owner da conta pode fazer isto.');
}

/** Workspace da requisição; obrigatório nas rotas de recursos de um workspace. */
export function workspaceOf(actor: Actor): string {
  if (!actor.workspaceId) throw problems.unprocessable('Informe o workspace (cabeçalho X-Argos-Workspace).');
  return actor.workspaceId;
}

export interface AuditQuery {
  workspaceId: string | null;
  cursor?: string | undefined;
  limit: number;
}

export class AuditService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async list(actor: Actor, query: AuditQuery) {
    if (query.workspaceId) {
      if (actor.workspaceId !== query.workspaceId) throw problems.forbidden('settings.read');
      if (!can(actor, 'settings.read')) throw problems.forbidden('settings.read');
    } else if (!(actor.kind === 'user' && actor.role === 'owner')) {
      throw problems.forbidden('owner', 'Só o owner vê o audit log da conta inteira.');
    }
    const filters = [
      ...(query.workspaceId ? [eq(auditLog.workspaceId, query.workspaceId)] : []),
      ...(query.cursor ? [lt(auditLog.id, query.cursor)] : []),
    ];
    const rows = await this.#db
      .select()
      .from(auditLog)
      .where(and(...filters))
      .orderBy(desc(auditLog.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((row) => ({
        id: row.id,
        workspace_id: row.workspaceId,
        actor: row.actorLabel,
        impersonator: row.impersonator,
        action: row.action,
        target_type: row.targetType,
        target_id: row.targetId,
        ip: row.ip,
        allowed: row.allowed,
        details: row.details,
        created_at: row.createdAt.toISOString(),
      })),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** Apaga registros mais antigos que a retenção de cada workspace (único DELETE que o trigger aceita). */
  async applyRetention(now: Date): Promise<number> {
    const all = await this.#db.select({ id: workspaces.id, days: workspaces.auditRetentionDays }).from(workspaces);
    let removed = 0;
    for (const workspace of all) {
      const cutoff = new Date(now.getTime() - workspace.days * 86_400_000);
      removed += await this.#db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL argos.audit_retention = 'on'`);
        const deleted = await tx
          .delete(auditLog)
          .where(and(eq(auditLog.workspaceId, workspace.id), lt(auditLog.createdAt, cutoff)))
          .returning({ id: auditLog.id });
        return deleted.length;
      });
    }
    return removed;
  }
}
