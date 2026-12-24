/**
 * Acesso do suporte ao console de um cliente (seção 3.5): link de uso único, válido por 15 minutos,
 * com o motivo obrigatório. Fica no audit log do master e no do silo (o cliente vê quem entrou e por quê).
 */
import type { SupportSessionResponse } from '@argos/shared/internal-api';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { tenantEvents, tenants, users } from '../db/schema.ts';
import type { SiloControl } from '../silos/control.ts';

export const supportSessionSchema = z.object({ reason: z.string().trim().min(5).max(500) });

const OPEN_STATUSES = new Set(['active', 'suspended']);

export class SupportService {
  readonly #db: Database;
  readonly #silos: SiloControl;

  constructor(db: Database, silos: SiloControl) {
    this.#db = db;
    this.#silos = silos;
  }

  async openSession(actor: Actor, tenantId: string, reason: string): Promise<SupportSessionResponse> {
    await requirePermission(this.#db, actor, 'support.impersonate', {
      action: 'support.impersonate',
      targetType: 'tenant',
      targetId: tenantId,
      details: { reason },
    });
    if (actor.kind !== 'user')
      throw problems.forbidden('support.impersonate', 'Só um operador identificado pode entrar.');
    const tenant = await this.#db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    if (!tenant) throw problems.notFound('Cliente não encontrado.');
    if (!OPEN_STATUSES.has(tenant.status)) throw problems.conflict('O console deste cliente não está disponível.');
    const operator = await this.#db.query.users.findFirst({ where: eq(users.id, actor.userId) });
    if (!operator) throw problems.unauthorized();
    const session = await this.#silos.supportSession(tenantId, {
      operator: { id: operator.id, name: operator.name, email: operator.email },
      reason,
    });
    await recordAudit(this.#db, actor, {
      action: 'support.impersonate',
      targetType: 'tenant',
      targetId: tenantId,
      details: { reason, expires_at: session.expires_at },
    });
    await this.#db.insert(tenantEvents).values({
      id: uuidv7(),
      tenantId,
      kind: 'support',
      actorUserId: operator.id,
      actorLabel: actor.label,
      reason,
      data: { expires_at: session.expires_at },
    });
    return session;
  }
}
