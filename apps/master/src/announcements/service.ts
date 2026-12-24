/**
 * Comunicados da plataforma (seção 3.5): o master guarda e envia a todos os silos no ar o conjunto
 * vigente e futuro (`POST /internal/announcements` substitui tudo). Silo fora do ar recebe no
 * próximo envio (job diário ou próxima mudança).
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { AnnouncementsBody } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { desc, eq, gt, isNotNull, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { announcements, silos } from '../db/schema.ts';
import type { SiloControl } from '../silos/control.ts';

export const announcementInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(5000),
    severity: z.enum(['info', 'warning', 'critical']).default('info'),
    starts_at: z.iso.datetime({ offset: true }),
    ends_at: z.iso.datetime({ offset: true }).nullable().default(null),
  })
  .refine((a) => a.ends_at === null || Date.parse(a.ends_at) > Date.parse(a.starts_at), {
    error: 'O fim precisa ser depois do início.',
    path: ['ends_at'],
  });

type AnnouncementRow = typeof announcements.$inferSelect;

export function serializeAnnouncement(row: AnnouncementRow) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    severity: row.severity,
    starts_at: row.startsAt.toISOString(),
    ends_at: row.endsAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

export interface AnnouncementsDeps {
  db: Database;
  clock: Clock;
  silos: SiloControl;
  onPushError?: (tenantId: string, error: unknown) => void;
}

export class AnnouncementsService {
  readonly #deps: AnnouncementsDeps;

  constructor(deps: AnnouncementsDeps) {
    this.#deps = deps;
  }

  async list() {
    const rows = await this.#deps.db.select().from(announcements).orderBy(desc(announcements.startsAt)).limit(200);
    return rows.map(serializeAnnouncement);
  }

  async create(actor: Actor, input: z.infer<typeof announcementInputSchema>) {
    await requirePermission(this.#deps.db, actor, 'announcements.write', { action: 'announcements.create' });
    const now = this.#deps.clock.now();
    const [row] = await this.#deps.db
      .insert(announcements)
      .values({
        id: uuidv7(),
        title: input.title,
        body: input.body,
        severity: input.severity,
        startsAt: new Date(input.starts_at),
        endsAt: input.ends_at ? new Date(input.ends_at) : null,
        createdByUserId: actor.kind === 'user' ? actor.userId : null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error('falha ao criar o comunicado');
    await recordAudit(this.#deps.db, actor, {
      action: 'announcements.create',
      targetType: 'announcement',
      targetId: row.id,
      details: { title: row.title },
    });
    const pushed = await this.pushAll();
    return { ...serializeAnnouncement(row), pushed };
  }

  async update(actor: Actor, id: string, input: z.infer<typeof announcementInputSchema>) {
    await requirePermission(this.#deps.db, actor, 'announcements.write', {
      action: 'announcements.update',
      targetType: 'announcement',
      targetId: id,
    });
    const [row] = await this.#deps.db
      .update(announcements)
      .set({
        title: input.title,
        body: input.body,
        severity: input.severity,
        startsAt: new Date(input.starts_at),
        endsAt: input.ends_at ? new Date(input.ends_at) : null,
        updatedAt: this.#deps.clock.now(),
      })
      .where(eq(announcements.id, id))
      .returning();
    if (!row) throw problems.notFound('Comunicado não encontrado.');
    await recordAudit(this.#deps.db, actor, {
      action: 'announcements.update',
      targetType: 'announcement',
      targetId: id,
    });
    const pushed = await this.pushAll();
    return { ...serializeAnnouncement(row), pushed };
  }

  async remove(actor: Actor, id: string) {
    await requirePermission(this.#deps.db, actor, 'announcements.write', {
      action: 'announcements.delete',
      targetType: 'announcement',
      targetId: id,
    });
    const deleted = await this.#deps.db
      .delete(announcements)
      .where(eq(announcements.id, id))
      .returning({ id: announcements.id });
    if (deleted.length === 0) throw problems.notFound('Comunicado não encontrado.');
    await recordAudit(this.#deps.db, actor, {
      action: 'announcements.delete',
      targetType: 'announcement',
      targetId: id,
    });
    await this.pushAll();
  }

  /** Comunicados vigentes e futuros, no formato da API interna. */
  async currentSet(): Promise<AnnouncementsBody> {
    const now = this.#deps.clock.now();
    const rows = await this.#deps.db
      .select()
      .from(announcements)
      .where(or(isNull(announcements.endsAt), gt(announcements.endsAt, now)))
      .orderBy(announcements.startsAt)
      .limit(50);
    return {
      announcements: rows.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body,
        severity: a.severity,
        starts_at: a.startsAt.toISOString(),
        ends_at: a.endsAt?.toISOString() ?? null,
      })),
    };
  }

  /** Envia o conjunto atual a todos os silos no ar; devolve quantos receberam. */
  async pushAll(): Promise<number> {
    const body = await this.currentSet();
    const targets = await this.#deps.db
      .select({ tenantId: silos.tenantId })
      .from(silos)
      .where(isNotNull(silos.internalUrl));
    let delivered = 0;
    for (const { tenantId } of targets) {
      try {
        if (await this.#deps.silos.pushAnnouncements(tenantId, body)) delivered++;
      } catch (error) {
        this.#deps.onPushError?.(tenantId, error);
      }
    }
    return delivered;
  }
}
