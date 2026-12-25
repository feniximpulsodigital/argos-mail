/**
 * Fluxos públicos das listas (seção 5.3), sem login:
 * - formulário de inscrição (`POST /public/lists/{id}/subscriptions`), com Turnstile opcional por workspace;
 * - confirmação do double opt-in (página com botão: o GET não muda nada, por causa de antivírus que abrem links);
 * - central de preferências por link assinado (listas, consentimento de rastreamento, sair de tudo);
 * - descadastro com confirmação por clique, desfazer, e o POST de um clique do RFC 8058.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashToken, problems, type CaptchaVerifier } from '@argos/server-kit';
import { and, asc, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../access/audit.ts';
import type { PublicActor } from '../access/permissions.ts';
import { blankToNull, emailInput, type ContactRow, type ContactsService } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database } from '../db/client.ts';
import { contacts, lists, messages, subscriptions, workspaces } from '../db/schema.ts';
import type { SiloKeys } from '../security/keys.ts';
import type { UsageService } from '../usage/service.ts';
import { CONFIRM_RESEND_MINUTES, CONFIRM_TTL_DAYS, type ListsService } from './service.ts';

/** Prazo para desfazer um descadastro pela própria página. */
export const UNDO_WINDOW_HOURS = 48;

export const publicSubscribeSchema = z.object({
  email: emailInput,
  first_name: z.string().trim().max(120).optional(),
  last_name: z.string().trim().max(120).optional(),
  /** Token do Turnstile (campo `cf-turnstile-response` no formulário HTML). */
  captcha_token: z.string().max(4096).optional(),
  /** Página para onde o formulário HTML volta depois do envio. */
  redirect_to: z.url({ protocol: /^https?$/ }).optional(),
});
export type PublicSubscribeInput = z.infer<typeof publicSubscribeSchema>;

export interface PublicDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  suppressions: Suppressions;
  lists: ListsService;
  contacts: ContactsService;
  usage: UsageService;
  publicUrl: string;
  /** Verificador do Turnstile a partir do segredo do workspace (injetável nos testes). */
  captcha: (secret: string) => CaptchaVerifier;
}

export interface PreferenceLink {
  workspaceId: string;
  contactId: string;
  listId: string | null;
  /** Mensagem de onde veio o link (atribui o descadastro à campanha no relatório). */
  messageId?: string | null;
}

function publicActor(workspaceId: string, label: string, ip: string | null): PublicActor {
  return { kind: 'public', label, workspaceId, ip };
}

export class PublicSubscriptionService {
  readonly #deps: PublicDeps;

  constructor(deps: PublicDeps) {
    this.#deps = deps;
  }

  // --- Links assinados -----------------------------------------------------------------------

  /** Token do link da central de preferências / descadastro (sem validade: links de emails antigos continuam valendo). */
  linkToken(link: PreferenceLink): string {
    return this.#deps.keys.signLink({
      w: link.workspaceId,
      c: link.contactId,
      ...(link.listId ? { l: link.listId } : {}),
      ...(link.messageId ? { m: link.messageId } : {}),
    });
  }

  preferencesUrl(link: PreferenceLink): string {
    return `${this.#deps.publicUrl}/p/preferencias/${this.linkToken(link)}`;
  }

  unsubscribeUrl(link: PreferenceLink): string {
    return `${this.#deps.publicUrl}/p/descadastro/${this.linkToken(link)}`;
  }

  async #resolveLink(token: string): Promise<{ link: PreferenceLink; contact: ContactRow }> {
    const payload = this.#deps.keys.verifyLink(token);
    const workspaceId = payload?.['w'];
    const contactId = payload?.['c'];
    if (!workspaceId || !contactId) throw problems.notFound('Link inválido.');
    const [contact] = await this.#deps.db
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, contactId), eq(contacts.workspaceId, workspaceId)));
    if (!contact) throw problems.notFound('Este contato não existe mais.');
    return { link: { workspaceId, contactId, listId: payload['l'] ?? null, messageId: payload['m'] ?? null }, contact };
  }

  // --- Formulário de inscrição ---------------------------------------------------------------

  async formInfo(listId: string) {
    const list = await this.#deps.lists.findAny(listId);
    if (list?.visibility !== 'public') throw problems.notFound('Lista não encontrada.');
    const [workspace] = await this.#deps.db.select().from(workspaces).where(eq(workspaces.id, list.workspaceId));
    return {
      list,
      turnstileSiteKey: workspace?.turnstileSecretEnc ? workspace.turnstileSiteKey : null,
      turnstileSecret: workspace?.turnstileSecretEnc
        ? this.#deps.keys.secretBox.decrypt(workspace.turnstileSecretEnc)
        : null,
    };
  }

  /**
   * Inscrição pelo formulário público. A resposta é a mesma exista ou não o contato. Confirmação por
   * email quando a lista tem double opt-in ou quando o endereço saiu antes (desta lista ou por bounce/reclamação).
   */
  async subscribe(
    listId: string,
    input: PublicSubscribeInput,
    ip: string | null,
  ): Promise<{ status: 'pending' | 'active' }> {
    const { db, clock, suppressions } = this.#deps;
    const { list, turnstileSecret } = await this.formInfo(listId);
    if (turnstileSecret) {
      const ok = input.captcha_token
        ? await this.#deps.captcha(turnstileSecret).verify(input.captcha_token, ip)
        : false;
      if (!ok) throw problems.unprocessable('Confirme que você não é um robô e tente de novo.');
    }
    const actor = publicActor(list.workspaceId, `formulário público (${input.email})`, ip);
    const now = clock.now();
    const pending = { token: null as string | null, email: input.email };
    const status = await db.transaction(async (tx) => {
      let [contact] = await tx
        .select()
        .from(contacts)
        .where(and(eq(contacts.workspaceId, list.workspaceId), eq(contacts.email, input.email)));
      if (!contact) {
        await this.#deps.usage.ensureCapacity('contacts', 1, tx);
        [contact] = await tx
          .insert(contacts)
          .values({
            id: uuidv7(),
            workspaceId: list.workspaceId,
            email: input.email,
            firstName: blankToNull(input.first_name),
            lastName: blankToNull(input.last_name),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning();
        if (!contact) throw problems.conflict('Tente de novo.');
      } else if ((!contact.firstName && input.first_name) || (!contact.lastName && input.last_name)) {
        // Visitante anônimo só preenche o que está vazio; nunca sobrescreve dados do contato.
        await tx
          .update(contacts)
          .set({
            ...(!contact.firstName && input.first_name ? { firstName: input.first_name } : {}),
            ...(!contact.lastName && input.last_name ? { lastName: input.last_name } : {}),
            updatedAt: now,
          })
          .where(eq(contacts.id, contact.id));
      }
      pending.email = contact.email;
      const current = await this.#deps.lists.subscription(list.id, contact.id, tx);
      if (current?.status === 'active') return 'active' as const;
      if (
        current?.status === 'pending' &&
        current.confirmExpiresAt &&
        current.confirmExpiresAt.getTime() - CONFIRM_TTL_DAYS * 86_400_000 >
          now.getTime() - CONFIRM_RESEND_MINUTES * 60_000
      ) {
        return 'pending' as const; // confirmação enviada há pouco: não reenvia
      }
      const suppression = await suppressions.stateFor(tx, list.workspaceId, contact.email);
      const refusedBefore =
        suppression.global !== null ||
        suppression.lists.has(list.id) ||
        (current !== null && current.status !== 'pending');
      if (list.doubleOptIn || refusedBefore) {
        pending.token = generateToken();
        await this.#deps.lists.applyStatus(tx, {
          list,
          contact,
          status: 'pending',
          source: 'public_form',
          actor,
          confirmToken: pending.token,
        });
        return 'pending' as const;
      }
      await this.#deps.lists.applyStatus(tx, { list, contact, status: 'active', source: 'public_form', actor });
      return 'active' as const;
    });
    if (pending.token) await this.#deps.lists.sendConfirmation(list, pending.email, pending.token);
    return { status };
  }

  // --- Confirmação (double opt-in) -----------------------------------------------------------

  async #pending(token: string) {
    const now = this.#deps.clock.now();
    const [row] = await this.#deps.db
      .select({ sub: subscriptions, list: lists, contact: contacts })
      .from(subscriptions)
      .innerJoin(lists, eq(lists.id, subscriptions.listId))
      .innerJoin(contacts, eq(contacts.id, subscriptions.contactId))
      .where(
        and(
          eq(subscriptions.confirmTokenHash, hashToken(token)),
          eq(subscriptions.status, 'pending'),
          gt(subscriptions.confirmExpiresAt, now),
        ),
      );
    return row ?? null;
  }

  async confirmation(token: string): Promise<{ listName: string; email: string } | null> {
    const row = await this.#pending(token);
    return row ? { listName: row.list.name, email: row.contact.email } : null;
  }

  /** O próprio contato confirmou: inscrição ativa e a memória de supressão deste endereço é liberada. */
  async confirm(token: string, ip: string | null): Promise<{ listName: string } | null> {
    const row = await this.#pending(token);
    if (!row) return null;
    const actor = publicActor(row.list.workspaceId, `contato ${row.contact.email}`, ip);
    await this.#deps.db.transaction(async (tx) => {
      await this.#deps.suppressions.clear(tx, row.list.workspaceId, row.contact.email, row.list.id, true);
      await this.#deps.lists.applyStatus(tx, {
        list: row.list,
        contact: row.contact,
        status: 'active',
        source: 'double_opt_in',
        actor,
      });
      await recordAudit(tx, actor, {
        action: 'subscriptions.confirmed',
        targetType: 'contact',
        targetId: row.contact.id,
        details: { list_id: row.list.id },
      });
    });
    return { listName: row.list.name };
  }

  // --- Central de preferências ---------------------------------------------------------------

  async preferences(token: string) {
    const { link, contact } = await this.#resolveLink(token);
    const subs = await this.#deps.db
      .select({ listId: subscriptions.listId, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.contactId, contact.id));
    const statusOf = new Map(subs.map((s) => [s.listId, s.status]));
    // Mostra as listas públicas e as privadas em que o contato está (ou esteve).
    const visible = await this.#deps.db
      .select()
      .from(lists)
      .where(
        and(
          eq(lists.workspaceId, link.workspaceId),
          or(eq(lists.visibility, 'public'), subs.length > 0 ? inArray(lists.id, [...statusOf.keys()]) : undefined),
        ),
      )
      .orderBy(asc(lists.name));
    return {
      email: contact.email,
      lists: visible.map((l) => ({
        id: l.id,
        name: l.name,
        description: l.description,
        subscribed: statusOf.get(l.id) === 'active' || statusOf.get(l.id) === 'pending',
        status: statusOf.get(l.id) ?? null,
      })),
      tracking: { opens: contact.trackOpens !== false, clicks: contact.trackClicks !== false },
    };
  }

  /**
   * Salva as escolhas do próprio contato (o link assinado prova que o email é dele): entra e sai de
   * listas sem precisar de nova confirmação; voltar a uma lista de onde saiu fica registrado.
   */
  async savePreferences(
    token: string,
    input: { list_ids: string[]; track_opens: boolean; track_clicks: boolean },
    ip: string | null,
  ): Promise<void> {
    const { link, contact } = await this.#resolveLink(token);
    const actor = publicActor(link.workspaceId, `contato ${contact.email}`, ip);
    const current = await this.preferences(token);
    const wanted = new Set(input.list_ids);
    const all = await this.#deps.db
      .select()
      .from(lists)
      .where(
        and(
          eq(lists.workspaceId, link.workspaceId),
          inArray(
            lists.id,
            current.lists.map((l) => l.id),
          ),
        ),
      );
    await this.#deps.db.transaction(async (tx) => {
      for (const list of all) {
        const before = current.lists.find((l) => l.id === list.id);
        const subscribed = before?.subscribed ?? false;
        if (wanted.has(list.id) && !subscribed) {
          if (before?.status === 'complained' || before?.status === 'unsubscribed' || before?.status === 'bounced') {
            await this.#deps.suppressions.clear(tx, link.workspaceId, contact.email, list.id, true);
            await recordAudit(tx, actor, {
              action: 'subscriptions.resubscribe',
              targetType: 'contact',
              targetId: contact.id,
              details: { list_id: list.id, previous: before.status, via: 'preference_center' },
            });
          }
          await this.#deps.lists.applyStatus(tx, {
            list,
            contact,
            status: 'active',
            source: 'preference_center',
            actor,
          });
        } else if (!wanted.has(list.id) && subscribed) {
          await this.#deps.lists.applyStatus(tx, {
            list,
            contact,
            status: 'unsubscribed',
            source: 'preference_center',
            actor,
          });
        }
      }
    });
    await this.#deps.contacts.setTrackingFromContact(actor, contact, {
      track_opens: input.track_opens,
      track_clicks: input.track_clicks,
    });
  }

  // --- Descadastro ---------------------------------------------------------------------------

  async unsubscribeInfo(token: string): Promise<{ email: string; listName: string | null }> {
    const { link, contact } = await this.#resolveLink(token);
    const list = link.listId ? await this.#deps.lists.findAny(link.listId) : null;
    return { email: contact.email, listName: list?.name ?? null };
  }

  /**
   * Sai da lista do link (ou de todas, se o link não tem lista). Também é o destino do POST de um
   * clique (RFC 8058) que os provedores de email fazem pelo cabeçalho `List-Unsubscribe-Post`.
   */
  async unsubscribe(
    token: string,
    ip: string | null,
    source: 'unsubscribe_link' | 'one_click',
  ): Promise<{ lists: string[] }> {
    const { link, contact } = await this.#resolveLink(token);
    const actor = publicActor(link.workspaceId, `contato ${contact.email}`, ip);
    const active = await this.#deps.db
      .select({ list: lists })
      .from(subscriptions)
      .innerJoin(lists, eq(lists.id, subscriptions.listId))
      .where(
        and(
          eq(subscriptions.contactId, contact.id),
          inArray(subscriptions.status, ['active', 'pending']),
          ...(link.listId ? [eq(subscriptions.listId, link.listId)] : []),
        ),
      );
    await this.#deps.db.transaction(async (tx) => {
      for (const { list } of active) {
        await this.#deps.lists.applyStatus(tx, { list, contact, status: 'unsubscribed', source, actor });
      }
      if (link.listId && active.length === 0) {
        // Já tinha saído ou nunca esteve: a memória de supressão garante que não volta sozinho.
        await this.#deps.suppressions.record(tx, link.workspaceId, contact.email, link.listId, 'unsubscribed');
      }
      if (link.messageId && active.length > 0) {
        await tx
          .update(messages)
          .set({ unsubscribedAt: this.#deps.clock.now() })
          .where(
            and(
              eq(messages.id, link.messageId),
              eq(messages.workspaceId, link.workspaceId),
              isNull(messages.unsubscribedAt),
            ),
          );
      }
      await recordAudit(tx, actor, {
        action: 'subscriptions.unsubscribed',
        targetType: 'contact',
        targetId: contact.id,
        details: { lists: active.map((a) => a.list.id), source },
      });
    });
    return { lists: active.map((a) => a.list.name) };
  }

  /** Desfaz o descadastro feito pelo mesmo link há pouco (ação do próprio contato, registrada). */
  async undoUnsubscribe(token: string, ip: string | null): Promise<{ lists: string[] }> {
    const { link, contact } = await this.#resolveLink(token);
    const actor = publicActor(link.workspaceId, `contato ${contact.email}`, ip);
    const since = new Date(this.#deps.clock.now().getTime() - UNDO_WINDOW_HOURS * 3_600_000);
    const recent = await this.#deps.db
      .select({ list: lists })
      .from(subscriptions)
      .innerJoin(lists, eq(lists.id, subscriptions.listId))
      .where(
        and(
          eq(subscriptions.contactId, contact.id),
          eq(subscriptions.status, 'unsubscribed'),
          gt(subscriptions.unsubscribedAt, since),
          ...(link.listId ? [eq(subscriptions.listId, link.listId)] : []),
        ),
      );
    await this.#deps.db.transaction(async (tx) => {
      for (const { list } of recent) {
        await this.#deps.suppressions.clear(tx, link.workspaceId, contact.email, list.id, false);
        await this.#deps.lists.applyStatus(tx, { list, contact, status: 'active', source: 'unsubscribe_undo', actor });
      }
      await recordAudit(tx, actor, {
        action: 'subscriptions.resubscribe',
        targetType: 'contact',
        targetId: contact.id,
        details: { lists: recent.map((r) => r.list.id), via: 'unsubscribe_undo' },
      });
    });
    return { lists: recent.map((r) => r.list.name) };
  }
}
