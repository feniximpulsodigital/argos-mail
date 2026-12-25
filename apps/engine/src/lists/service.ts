/**
 * Listas e inscrições (seção 5.3): públicas ou privadas, com ou sem confirmação dupla (double opt-in).
 * Regras que não se negociam:
 * - nada reinscreve sozinho: quem saiu de uma lista só volta por ação explícita, registrada;
 * - quem saiu e se inscreve de novo por formulário público precisa confirmar por email;
 * - reclamação de spam bloqueia a inscrição pela equipe: só o próprio contato, confirmando, volta.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, problems } from '@argos/server-kit';
import { and, asc, count, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Signals } from '../automations/signals.ts';
import { addContactEvent, type ContactRow } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { consentRecords, contacts, lists, subscriptions } from '../db/schema.ts';
import { systemEmails, type SystemMailer } from '../mail/system-mail.ts';
import { emitSubscriptionEvents } from '../webhooks/outbox.ts';

export const CONFIRM_TTL_DAYS = 7;
/** Não reenvia o email de confirmação para o mesmo endereço antes disto (evita usar o formulário para lotar uma caixa). */
export const CONFIRM_RESEND_MINUTES = 10;

export type SubscriptionStatus = 'active' | 'pending' | 'unsubscribed' | 'bounced' | 'complained';

export const listInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  visibility: z.enum(['public', 'private']).default('private'),
  double_opt_in: z.boolean().default(false),
});
export const listUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  visibility: z.enum(['public', 'private']).optional(),
  double_opt_in: z.boolean().optional(),
});

export const subscribeSchema = z.object({
  contact_id: z.uuid(),
  /** Reinscrição explícita de quem saiu da lista (fica no audit log). */
  resubscribe: z.boolean().default(false),
  /** Padrão: a configuração da lista. `false` só quando o consentimento foi obtido de outra forma. */
  require_confirmation: z.boolean().optional(),
});

export const membersQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: z.enum(['active', 'pending', 'unsubscribed', 'bounced', 'complained']).optional(),
});

export type ListRow = typeof lists.$inferSelect;

export function serializeList(row: ListRow, counts?: Partial<Record<SubscriptionStatus, number>>) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    double_opt_in: row.doubleOptIn,
    ...(counts
      ? {
          counts: {
            active: counts.active ?? 0,
            pending: counts.pending ?? 0,
            unsubscribed: counts.unsubscribed ?? 0,
            bounced: counts.bounced ?? 0,
            complained: counts.complained ?? 0,
          },
        }
      : {}),
    created_at: row.createdAt.toISOString(),
  };
}

export interface ListsDeps {
  db: Database;
  clock: Clock;
  suppressions: Suppressions;
  mailer: SystemMailer;
  publicUrl: string;
  signals: Signals;
}

/** Resultado de "adicionar à lista" pela automação. */
export type AutomationListAdd =
  { result: 'added' | 'already' } | { result: 'pending'; token: string } | { result: 'refused'; reason: string };

export interface StatusChange {
  list: ListRow;
  contact: ContactRow;
  status: SubscriptionStatus;
  source: string;
  actor: Actor;
  /** Para `pending`: token de confirmação (o hash vai para o banco). */
  confirmToken?: string;
}

export class ListsService {
  readonly #deps: ListsDeps;

  constructor(deps: ListsDeps) {
    this.#deps = deps;
  }

  async find(workspaceId: string, id: string, executor: DbExecutor = this.#deps.db): Promise<ListRow> {
    const [row] = await executor
      .select()
      .from(lists)
      .where(and(eq(lists.id, id), eq(lists.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Lista não encontrada.');
    return row;
  }

  async findAny(id: string): Promise<ListRow | null> {
    const [row] = await this.#deps.db.select().from(lists).where(eq(lists.id, id));
    return row ?? null;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'lists.read');
    const rows = await this.#deps.db
      .select()
      .from(lists)
      .where(eq(lists.workspaceId, workspaceId))
      .orderBy(asc(lists.name));
    const counts = await this.#deps.db
      .select({ listId: subscriptions.listId, status: subscriptions.status, n: count() })
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .groupBy(subscriptions.listId, subscriptions.status);
    return rows.map((row) =>
      serializeList(row, Object.fromEntries(counts.filter((c) => c.listId === row.id).map((c) => [c.status, c.n]))),
    );
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'lists.read');
    const row = await this.find(workspaceId, id);
    const counts = await this.#deps.db
      .select({ status: subscriptions.status, n: count() })
      .from(subscriptions)
      .where(eq(subscriptions.listId, id))
      .groupBy(subscriptions.status);
    return {
      ...serializeList(row, Object.fromEntries(counts.map((c) => [c.status, c.n]))),
      form_url: `${this.#deps.publicUrl}/public/lists/${row.id}/subscriptions`,
    };
  }

  async create(actor: Actor, input: z.infer<typeof listInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'lists.write', { action: 'lists.create' });
    const now = this.#deps.clock.now();
    const [row] = await this.#deps.db
      .insert(lists)
      .values({
        id: uuidv7(),
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        visibility: input.visibility,
        doubleOptIn: input.double_opt_in,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error('falha ao criar a lista');
    await recordAudit(this.#deps.db, actor, {
      action: 'lists.create',
      targetType: 'list',
      targetId: row.id,
      details: { name: row.name },
    });
    return serializeList(row);
  }

  async update(actor: Actor, id: string, input: z.infer<typeof listUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'lists.write', {
      action: 'lists.update',
      targetType: 'list',
      targetId: id,
    });
    await this.find(workspaceId, id);
    const [row] = await this.#deps.db
      .update(lists)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        ...(input.double_opt_in !== undefined ? { doubleOptIn: input.double_opt_in } : {}),
        updatedAt: this.#deps.clock.now(),
      })
      .where(eq(lists.id, id))
      .returning();
    if (!row) throw problems.notFound('Lista não encontrada.');
    await recordAudit(this.#deps.db, actor, {
      action: 'lists.update',
      targetType: 'list',
      targetId: id,
      details: input,
    });
    return serializeList(row);
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'lists.write', {
      action: 'lists.delete',
      targetType: 'list',
      targetId: id,
    });
    const row = await this.find(workspaceId, id);
    await this.#deps.db.delete(lists).where(eq(lists.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'lists.delete',
      targetType: 'list',
      targetId: id,
      details: { name: row.name },
    });
  }

  async members(actor: Actor, listId: string, query: z.infer<typeof membersQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'lists.read');
    assertCan(actor, 'contacts.read');
    await this.find(workspaceId, listId);
    const rows = await this.#deps.db
      .select({ sub: subscriptions, email: contacts.email, firstName: contacts.firstName, lastName: contacts.lastName })
      .from(subscriptions)
      .innerJoin(contacts, eq(contacts.id, subscriptions.contactId))
      .where(
        and(
          eq(subscriptions.listId, listId),
          ...(query.status ? [eq(subscriptions.status, query.status)] : []),
          ...(query.cursor ? [lt(subscriptions.contactId, query.cursor)] : []),
        ),
      )
      .orderBy(desc(subscriptions.contactId))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((r) => ({
        contact_id: r.sub.contactId,
        email: r.email,
        first_name: r.firstName,
        last_name: r.lastName,
        status: r.sub.status,
        source: r.sub.source,
        confirmed_at: r.sub.confirmedAt?.toISOString() ?? null,
        unsubscribed_at: r.sub.unsubscribedAt?.toISOString() ?? null,
        created_at: r.sub.createdAt.toISOString(),
      })),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.sub.contactId ?? null) : null,
    };
  }

  async #contact(workspaceId: string, id: string, executor: DbExecutor): Promise<ContactRow> {
    const [row] = await executor
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)));
    if (!row) throw problems.notFound('Contato não encontrado.');
    return row;
  }

  async subscription(listId: string, contactId: string, executor: DbExecutor = this.#deps.db) {
    const [row] = await executor
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.listId, listId), eq(subscriptions.contactId, contactId)));
    return row ?? null;
  }

  /**
   * Muda o status de uma inscrição e deixa tudo registrado: consentimento, linha do tempo e memória
   * de supressão (gravada ao sair; apagada só quando o próprio contato confirma ou numa reinscrição explícita).
   */
  async applyStatus(tx: DbExecutor, change: StatusChange): Promise<void> {
    const { list, contact, status, source, actor } = change;
    const now = this.#deps.clock.now();
    const confirm =
      status === 'pending' && change.confirmToken
        ? {
            confirmTokenHash: hashToken(change.confirmToken),
            confirmExpiresAt: new Date(now.getTime() + CONFIRM_TTL_DAYS * 86_400_000),
          }
        : { confirmTokenHash: null, confirmExpiresAt: null };
    const values = {
      status,
      source,
      ...confirm,
      ...(status === 'active' ? { confirmedAt: now } : {}),
      ...(status === 'unsubscribed' ? { unsubscribedAt: now } : {}),
      updatedAt: now,
    };
    const [previous] = await tx
      .select({ status: subscriptions.status })
      .from(subscriptions)
      .where(and(eq(subscriptions.listId, list.id), eq(subscriptions.contactId, contact.id)));
    await tx
      .insert(subscriptions)
      .values({ listId: list.id, contactId: contact.id, workspaceId: list.workspaceId, createdAt: now, ...values })
      .onConflictDoUpdate({ target: [subscriptions.listId, subscriptions.contactId], set: values });
    if (status === 'active' || status === 'unsubscribed') {
      await tx.insert(consentRecords).values({
        id: uuidv7(),
        workspaceId: list.workspaceId,
        contactId: contact.id,
        kind: 'subscription',
        listId: list.id,
        granted: status === 'active',
        source,
        ip: actor.kind === 'system' ? null : actor.ip,
        createdAt: now,
      });
    }
    if (status === 'unsubscribed') {
      await this.#deps.suppressions.record(tx, list.workspaceId, contact.email, list.id, 'unsubscribed');
    } else if (status === 'bounced' || status === 'complained') {
      await this.#deps.suppressions.record(tx, list.workspaceId, contact.email, null, status);
    }
    await addContactEvent(tx, list.workspaceId, contact.id, `subscription.${status}`, {
      list_id: list.id,
      list_name: list.name,
      source,
    });
    if ((status === 'active' || status === 'unsubscribed') && previous?.status !== status) {
      await emitSubscriptionEvents(
        tx,
        list.workspaceId,
        status === 'active' ? 'contact.subscribed' : 'contact.unsubscribed',
        list,
        [contact.id],
        now,
        source,
      );
    }
    if (status === 'active' && previous?.status !== 'active') {
      await this.#deps.signals.listJoined(tx, list.workspaceId, list.id, [contact.id]);
    } else if (previous?.status !== status) {
      await this.#deps.signals.contactsChanged(tx, list.workspaceId);
    }
  }

  /**
   * "Adicionar à lista" de uma automação: as mesmas regras da inscrição pela equipe, mas **nunca**
   * reinscreve quem saiu, deu bounce ou reclamou (não há a opção `resubscribe`). Lista com confirmação
   * dupla fica pendente e o contato recebe o email de confirmação (enviado por quem chamou, depois do commit).
   */
  async addFromAutomation(
    tx: DbExecutor,
    list: ListRow,
    contact: ContactRow,
    actor: Actor,
  ): Promise<AutomationListAdd> {
    const current = await this.subscription(list.id, contact.id, tx);
    if (current?.status === 'active') return { result: 'already' };
    if (current?.status === 'pending') return { result: 'already' };
    if (current) return { result: 'refused', reason: `status na lista: ${current.status}` };
    const suppression = await this.#deps.suppressions.stateFor(tx, list.workspaceId, contact.email);
    if (suppression.global) return { result: 'refused', reason: `destinatário suprimido (${suppression.global})` };
    if (suppression.lists.has(list.id)) return { result: 'refused', reason: 'saiu desta lista antes' };
    if (list.doubleOptIn) {
      const token = generateToken();
      await this.applyStatus(tx, {
        list,
        contact,
        status: 'pending',
        source: 'automation',
        actor,
        confirmToken: token,
      });
      return { result: 'pending', token };
    }
    await this.applyStatus(tx, { list, contact, status: 'active', source: 'automation', actor });
    return { result: 'added' };
  }

  /** "Remover da lista" de uma automação: tira a inscrição sem registrar descadastro (o contato não pediu). */
  async removeFromAutomation(tx: DbExecutor, list: ListRow, contact: ContactRow): Promise<boolean> {
    const removed = await tx
      .delete(subscriptions)
      .where(
        and(
          eq(subscriptions.listId, list.id),
          eq(subscriptions.contactId, contact.id),
          // Quem saiu (ou deu bounce/reclamou) continua registrado: a memória do descadastro fica.
          inArray(subscriptions.status, ['active', 'pending']),
        ),
      )
      .returning({ status: subscriptions.status });
    if (removed.length === 0) return false;
    await addContactEvent(tx, list.workspaceId, contact.id, 'subscription.removed', {
      list_id: list.id,
      list_name: list.name,
      source: 'automation',
      previous: removed[0]?.status,
    });
    await this.#deps.signals.contactsChanged(tx, list.workspaceId);
    return true;
  }

  /** Inscrição feita pela equipe (console/API/importação individual). */
  async subscribe(actor: Actor, listId: string, input: z.infer<typeof subscribeSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'lists.write', {
      action: 'subscriptions.create',
      targetType: 'list',
      targetId: listId,
      details: { contact_id: input.contact_id },
    });
    const list = await this.find(workspaceId, listId);
    const pending = { token: null as string | null, email: '' };
    const status = await this.#deps.db.transaction(async (tx) => {
      const contact = await this.#contact(workspaceId, input.contact_id, tx);
      pending.email = contact.email;
      const current = await this.subscription(listId, contact.id, tx);
      if (current && (current.status === 'active' || current.status === 'pending')) return current.status;
      const suppression = await this.#deps.suppressions.stateFor(tx, workspaceId, contact.email);
      if (suppression.global === 'complained' || current?.status === 'complained') {
        throw problems.conflict(
          'Este contato marcou um email como spam. Só ele pode voltar, inscrevendo-se pelo formulário e confirmando por email.',
        );
      }
      const refused =
        suppression.global === 'bounced' ||
        suppression.lists.has(listId) ||
        current?.status === 'unsubscribed' ||
        current?.status === 'bounced';
      if (refused && !input.resubscribe) {
        throw problems.conflict(
          'O contato saiu desta lista (ou o endereço deu bounce). Para reinscrever, envie resubscribe=true; a ação fica no audit log.',
        );
      }
      if (refused) {
        await this.#deps.suppressions.clear(tx, workspaceId, contact.email, listId, suppression.global === 'bounced');
        await recordAudit(tx, actor, {
          action: 'subscriptions.resubscribe',
          targetType: 'contact',
          targetId: contact.id,
          details: { list_id: listId, previous: current?.status ?? 'suppressed' },
        });
      }
      const needsConfirmation = input.require_confirmation ?? list.doubleOptIn;
      if (needsConfirmation) {
        pending.token = generateToken();
        await this.applyStatus(tx, {
          list,
          contact,
          status: 'pending',
          source: actor.kind,
          actor,
          confirmToken: pending.token,
        });
      } else {
        await this.applyStatus(tx, { list, contact, status: 'active', source: actor.kind, actor });
      }
      await recordAudit(tx, actor, {
        action: 'subscriptions.create',
        targetType: 'contact',
        targetId: contact.id,
        details: { list_id: listId, status: needsConfirmation ? 'pending' : 'active' },
      });
      return needsConfirmation ? 'pending' : 'active';
    });
    if (pending.token) await this.sendConfirmation(list, pending.email, pending.token);
    return { list_id: listId, contact_id: input.contact_id, status };
  }

  async unsubscribe(actor: Actor, listId: string, contactId: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'lists.write', {
      action: 'subscriptions.delete',
      targetType: 'list',
      targetId: listId,
      details: { contact_id: contactId },
    });
    const list = await this.find(workspaceId, listId);
    await this.#deps.db.transaction(async (tx) => {
      const contact = await this.#contact(workspaceId, contactId, tx);
      const current = await this.subscription(listId, contactId, tx);
      if (!current) throw problems.notFound('O contato não está nesta lista.');
      if (current.status === 'unsubscribed') return;
      await this.applyStatus(tx, { list, contact, status: 'unsubscribed', source: actor.kind, actor });
      await recordAudit(tx, actor, {
        action: 'subscriptions.delete',
        targetType: 'contact',
        targetId: contactId,
        details: { list_id: listId },
      });
    });
  }

  async sendConfirmation(list: ListRow, email: string, token: string): Promise<void> {
    const account = await this.#deps.db.query.siloSettings.findFirst({ columns: { displayName: true } });
    await this.#deps.mailer.send(
      systemEmails.confirmSubscription(email, {
        listName: list.name,
        sender: account?.displayName ?? 'Argos Mail',
        url: `${this.#deps.publicUrl}/p/confirmar/${token}`,
      }),
    );
  }

  async accountName(): Promise<string> {
    const row = await this.#deps.db.query.siloSettings.findFirst({ columns: { displayName: true } });
    return row?.displayName ?? 'Argos Mail';
  }

  /** Assinantes ativos por lista (para os relatórios e o painel). */
  async activeCount(listId: string): Promise<number> {
    const [row] = await this.#deps.db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(subscriptions)
      .where(and(eq(subscriptions.listId, listId), eq(subscriptions.status, 'active')));
    return row?.n ?? 0;
  }
}
