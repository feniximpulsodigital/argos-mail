/**
 * Remetentes de um workspace (seção 5.6, passo 3): qualquer endereço de um domínio verificado da
 * conta, com nome de exibição e "Responder para" (padrão: o próprio remetente).
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, asc, count, eq } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { broadcasts, senders, sendingDomains, transactionalNotifications } from '../db/schema.ts';

const emailSchema = z
  .email()
  .max(254)
  .transform((value) => value.trim().toLowerCase());

export const senderInputSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1).max(120),
  reply_to: emailSchema.nullable().optional(),
  is_default: z.boolean().default(false),
});
export const senderUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  reply_to: emailSchema.nullable().optional(),
  is_default: z.boolean().optional(),
});

type SenderRow = typeof senders.$inferSelect;
type DomainRow = typeof sendingDomains.$inferSelect;

export function serializeSender(row: SenderRow, domain?: DomainRow) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    reply_to: row.replyTo,
    is_default: row.isDefault,
    domain_id: row.domainId,
    ...(domain ? { domain_verified: domain.status === 'verified' } : {}),
    created_at: row.createdAt.toISOString(),
  };
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

export class SendersService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'settings.read');
    const rows = await this.#db
      .select({ sender: senders, domain: sendingDomains })
      .from(senders)
      .innerJoin(sendingDomains, eq(sendingDomains.id, senders.domainId))
      .where(eq(senders.workspaceId, workspaceId))
      .orderBy(asc(senders.email));
    return rows.map((row) => serializeSender(row.sender, row.domain));
  }

  /** Remetente do workspace com o domínio dele; o domínio precisa estar verificado para enviar. */
  async resolve(workspaceId: string, id: string): Promise<{ sender: SenderRow; domain: DomainRow }> {
    const [row] = await this.#db
      .select({ sender: senders, domain: sendingDomains })
      .from(senders)
      .innerJoin(sendingDomains, eq(sendingDomains.id, senders.domainId))
      .where(and(eq(senders.id, id), eq(senders.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Remetente não encontrado.');
    return row;
  }

  async #verifiedDomain(email: string): Promise<DomainRow> {
    const name = domainOf(email);
    const domain = await this.#db.query.sendingDomains.findFirst({ where: eq(sendingDomains.domain, name) });
    if (!domain) {
      throw problems.unprocessable(
        `O domínio ${name} não está cadastrado na sua conta. Cadastre e verifique o domínio antes de criar remetentes nele.`,
      );
    }
    if (domain.status !== 'verified') {
      throw problems.unprocessable(
        `O domínio ${name} ainda não foi verificado. Publique os registros de DNS e aguarde a verificação.`,
      );
    }
    return domain;
  }

  async create(actor: Actor, input: z.infer<typeof senderInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', {
      action: 'senders.create',
      details: { email: input.email },
    });
    const domain = await this.#verifiedDomain(input.email);
    const now = this.#clock.now();
    const row = await this.#db.transaction(async (tx) => {
      const [existing] = await tx.select({ n: count() }).from(senders).where(eq(senders.workspaceId, workspaceId));
      const makeDefault = input.is_default || (existing?.n ?? 0) === 0;
      if (makeDefault) await tx.update(senders).set({ isDefault: false }).where(eq(senders.workspaceId, workspaceId));
      const [created] = await tx
        .insert(senders)
        .values({
          id: uuidv7(),
          workspaceId,
          domainId: domain.id,
          email: input.email,
          name: input.name,
          replyTo: input.reply_to ?? null,
          isDefault: makeDefault,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      return created;
    });
    if (!row) throw problems.conflict('Este remetente já existe neste workspace.');
    await recordAudit(this.#db, actor, {
      action: 'senders.create',
      targetType: 'sender',
      targetId: row.id,
      details: { email: row.email },
    });
    return serializeSender(row, domain);
  }

  async update(actor: Actor, id: string, input: z.infer<typeof senderUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', {
      action: 'senders.update',
      targetType: 'sender',
      targetId: id,
    });
    const { domain } = await this.resolve(workspaceId, id);
    const row = await this.#db.transaction(async (tx) => {
      if (input.is_default)
        await tx.update(senders).set({ isDefault: false }).where(eq(senders.workspaceId, workspaceId));
      const [updated] = await tx
        .update(senders)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.reply_to !== undefined ? { replyTo: input.reply_to } : {}),
          ...(input.is_default !== undefined ? { isDefault: input.is_default } : {}),
          updatedAt: this.#clock.now(),
        })
        .where(eq(senders.id, id))
        .returning();
      return updated;
    });
    if (!row) throw problems.notFound('Remetente não encontrado.');
    await recordAudit(this.#db, actor, { action: 'senders.update', targetType: 'sender', targetId: id });
    return serializeSender(row, domain);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'settings.write', {
      action: 'senders.delete',
      targetType: 'sender',
      targetId: id,
    });
    await this.resolve(workspaceId, id);
    const [inUse] = await this.#db
      .select({ n: count() })
      .from(transactionalNotifications)
      .where(eq(transactionalNotifications.senderId, id));
    if ((inUse?.n ?? 0) > 0) throw problems.conflict('Este remetente é usado por notificações transacionais.');
    const [inBroadcasts] = await this.#db.select({ n: count() }).from(broadcasts).where(eq(broadcasts.senderId, id));
    if ((inBroadcasts?.n ?? 0) > 0) throw problems.conflict('Este remetente é usado por campanhas.');
    await this.#db.delete(senders).where(eq(senders.id, id));
    await recordAudit(this.#db, actor, { action: 'senders.delete', targetType: 'sender', targetId: id });
  }
}
