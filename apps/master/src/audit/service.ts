import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import type { DbExecutor } from '../db/client.ts';
import { auditLog } from '../db/schema.ts';
import { actorUserId, roleAllows, type Actor, type Permission } from '../auth/permissions.ts';

export interface AuditEntry {
  action: string;
  targetType?: string;
  targetId?: string;
  allowed?: boolean;
  details?: Record<string, unknown>;
}

/** Grava uma linha no audit log (somente inclusão; ver migration 0001). */
export async function recordAudit(db: DbExecutor, actor: Actor, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    id: uuidv7(),
    actorUserId: actorUserId(actor),
    actorLabel: actor.label,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    ip: actor.kind === 'user' ? actor.ip : null,
    allowed: entry.allowed ?? true,
    details: entry.details ?? null,
  });
}

/**
 * Confere a permissão no service (CLAUDE.md §5): o sistema pode tudo; um usuário sem permissão gera
 * um registro `allowed = false` no audit log e um 403 com `required_permission`.
 */
export async function requirePermission(
  db: DbExecutor,
  actor: Actor,
  permission: Permission,
  attempt: Omit<AuditEntry, 'allowed'>,
): Promise<void> {
  if (actor.kind === 'system' || roleAllows(actor.role, permission)) return;
  await recordAudit(db, actor, { ...attempt, allowed: false, details: { ...attempt.details, permission } });
  throw problems.forbidden(permission);
}
