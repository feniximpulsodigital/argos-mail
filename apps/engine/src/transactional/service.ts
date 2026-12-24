/**
 * Email transacional (seção 5.7): notificações configuradas (template + remetente + rastreamento)
 * e o envio `POST /v1/transactional/send`. O contato é criado ou atualizado na hora; `external_id`
 * garante um só envio mesmo com chamadas simultâneas. Erro de template não envia (422 com o erro).
 */
import { renderMessage, TemplateError } from '@argos/email';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { HttpProblem, problems } from '@argos/server-kit';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor, SystemActor } from '../access/permissions.ts';
import { emailInput, type ContactRow, type ContactsService } from '../contacts/service.ts';
import type { Suppressions } from '../contacts/suppression.ts';
import type { Database } from '../db/client.ts';
import { contacts, transactionalNotifications, workspaces, type StoredAttachment } from '../db/schema.ts';
import { serializeMessage, type MessagesService } from '../messages/service.ts';
import type { SendingRuntime } from '../sending/dispatcher.ts';
import type { SendersService } from '../sending/senders.ts';
import { shouldTrack } from '../sending/tracking.ts';
import { templateProblem, type TemplatesService } from '../templates/service.ts';
import type { UsageService } from '../usage/service.ts';

const keySchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use letras minúsculas, números, - e _.');

export const notificationInputSchema = z.object({
  key: keySchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  template_id: z.uuid(),
  sender_id: z.uuid(),
  track_opens: z.boolean().default(true),
  track_clicks: z.boolean().default(true),
});
export const notificationUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  template_id: z.uuid().optional(),
  sender_id: z.uuid().optional(),
  track_opens: z.boolean().optional(),
  track_clicks: z.boolean().optional(),
});

/** 10 MB no total de anexos (decodificados). */
export const MAX_ATTACHMENTS_BYTES = 10 * 1024 * 1024;

const attachmentSchema = z.object({
  filename: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\\/\r\n]+$/, 'Nome de arquivo inválido.'),
  content_type: z
    .string()
    .trim()
    .regex(/^[\w.+-]+\/[\w.+-]+$/, 'Tipo de conteúdo inválido.')
    .default('application/octet-stream'),
  /** Conteúdo em base64. */
  content: z.base64().min(1),
  /** Para imagens inline: o HTML usa `cid:<content_id>`. */
  content_id: z
    .string()
    .trim()
    .max(100)
    .regex(/^[\w.@-]+$/)
    .optional(),
  disposition: z.enum(['attachment', 'inline']).optional(),
});

export const transactionalSendSchema = z
  .object({
    /** Chave da notificação configurada. */
    notification: keySchema,
    contact: z
      .object({
        email: emailInput,
        first_name: z.string().trim().max(120).nullable().optional(),
        last_name: z.string().trim().max(120).nullable().optional(),
        external_id: z.string().trim().max(255).nullable().optional(),
      })
      .strict(),
    /** Variáveis livres do template (`{{ data.pedido }}`). */
    data: z.record(z.string(), z.unknown()).default({}),
    external_id: z.string().trim().min(1).max(255).optional(),
    cc: z.array(emailInput).max(10).default([]),
    bcc: z.array(emailInput).max(10).default([]),
    reply_to: emailInput.optional(),
    attachments: z.array(attachmentSchema).max(10).default([]),
    metadata: z.record(z.string(), z.unknown()).default({}),
    tracking: z.object({ opens: z.boolean().optional(), clicks: z.boolean().optional() }).default({}),
  })
  .refine((body) => JSON.stringify(body.metadata).length <= 16_384, {
    error: 'Metadados com no máximo 16 KB.',
    path: ['metadata'],
  });

export const templateTestSchema = z.object({
  sender_id: z.uuid(),
  to: z.array(emailInput).min(1).max(5),
  variables: z.record(z.string(), z.unknown()).optional(),
});

type NotificationRow = typeof transactionalNotifications.$inferSelect;

export function serializeNotification(row: NotificationRow) {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    template_id: row.templateId,
    sender_id: row.senderId,
    track_opens: row.trackOpens,
    track_clicks: row.trackClicks,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** Variáveis do Liquid: o contato, os dados da chamada e o workspace. Tudo é dado, nunca código. */
export function templateVariables(
  contact: ContactRow | null,
  email: string,
  data: Record<string, unknown>,
  workspaceName: string,
) {
  return {
    contact: {
      id: contact?.id ?? null,
      email,
      first_name: contact?.firstName ?? null,
      last_name: contact?.lastName ?? null,
      phone: contact?.phone ?? null,
      external_id: contact?.externalId ?? null,
      language: contact?.language ?? null,
      custom: contact?.custom ?? {},
    },
    data,
    workspace: { name: workspaceName },
  };
}

export interface TransactionalDeps {
  db: Database;
  clock: Clock;
  contacts: ContactsService;
  suppressions: Suppressions;
  senders: SendersService;
  templates: TemplatesService;
  messages: MessagesService;
  usage: UsageService;
  runtime: SendingRuntime;
  publicUrl: string;
}

export class TransactionalService {
  readonly #deps: TransactionalDeps;

  constructor(deps: TransactionalDeps) {
    this.#deps = deps;
  }

  async #find(workspaceId: string, id: string): Promise<NotificationRow> {
    const row = await this.#deps.db.query.transactionalNotifications.findFirst({
      where: and(eq(transactionalNotifications.id, id), eq(transactionalNotifications.workspaceId, workspaceId)),
    });
    if (!row) throw problems.notFound('Notificação não encontrada.');
    return row;
  }

  async list(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'transactional.read');
    const rows = await this.#deps.db
      .select()
      .from(transactionalNotifications)
      .where(eq(transactionalNotifications.workspaceId, workspaceId))
      .orderBy(asc(transactionalNotifications.name));
    return rows.map(serializeNotification);
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'transactional.read');
    return serializeNotification(await this.#find(workspaceId, id));
  }

  async #checkRefs(workspaceId: string, templateId: string | undefined, senderId: string | undefined) {
    if (templateId) await this.#deps.templates.compiled(workspaceId, templateId);
    if (senderId) await this.#deps.senders.resolve(workspaceId, senderId);
  }

  async create(actor: Actor, input: z.infer<typeof notificationInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'transactional.write', {
      action: 'transactional.create',
      details: { key: input.key },
    });
    await this.#checkRefs(workspaceId, input.template_id, input.sender_id);
    const now = this.#deps.clock.now();
    const [row] = await this.#deps.db
      .insert(transactionalNotifications)
      .values({
        id: uuidv7(),
        workspaceId,
        key: input.key,
        name: input.name,
        description: input.description ?? null,
        templateId: input.template_id,
        senderId: input.sender_id,
        trackOpens: input.track_opens,
        trackClicks: input.track_clicks,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw problems.conflict(`Já existe uma notificação com a chave "${input.key}".`);
    await recordAudit(this.#deps.db, actor, {
      action: 'transactional.create',
      targetType: 'transactional_notification',
      targetId: row.id,
      details: { key: row.key },
    });
    return serializeNotification(row);
  }

  async update(actor: Actor, id: string, input: z.infer<typeof notificationUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'transactional.write', {
      action: 'transactional.update',
      targetType: 'transactional_notification',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    await this.#checkRefs(workspaceId, input.template_id, input.sender_id);
    const [row] = await this.#deps.db
      .update(transactionalNotifications)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.template_id !== undefined ? { templateId: input.template_id } : {}),
        ...(input.sender_id !== undefined ? { senderId: input.sender_id } : {}),
        ...(input.track_opens !== undefined ? { trackOpens: input.track_opens } : {}),
        ...(input.track_clicks !== undefined ? { trackClicks: input.track_clicks } : {}),
        updatedAt: this.#deps.clock.now(),
      })
      .where(eq(transactionalNotifications.id, id))
      .returning();
    if (!row) throw problems.notFound('Notificação não encontrada.');
    await recordAudit(this.#deps.db, actor, {
      action: 'transactional.update',
      targetType: 'transactional_notification',
      targetId: id,
    });
    return serializeNotification(row);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'transactional.write', {
      action: 'transactional.delete',
      targetType: 'transactional_notification',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    await this.#deps.db.delete(transactionalNotifications).where(eq(transactionalNotifications.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'transactional.delete',
      targetType: 'transactional_notification',
      targetId: id,
    });
  }

  /** Cria ou atualiza o contato do envio (sem exigir `contacts.write` da credencial). */
  async #upsertContact(workspaceId: string, input: z.infer<typeof transactionalSendSchema>['contact']) {
    const system: SystemActor = { kind: 'system', label: 'transacional', workspaceId };
    const changes = {
      ...(input.first_name !== undefined ? { first_name: input.first_name } : {}),
      ...(input.last_name !== undefined ? { last_name: input.last_name } : {}),
      ...(input.external_id !== undefined ? { external_id: input.external_id } : {}),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = await this.#deps.contacts.findByEmail(workspaceId, input.email);
      if (existing) {
        if (Object.keys(changes).length > 0) await this.#deps.contacts.update(system, existing.id, changes);
        return existing.id;
      }
      try {
        return (await this.#deps.contacts.create(system, { email: input.email, ...changes })).id;
      } catch (error) {
        // Outra chamada criou o mesmo contato ao mesmo tempo: relê e segue.
        if (!(error instanceof HttpProblem && error.problem.status === 409)) throw error;
      }
    }
    throw problems.conflict('Não foi possível gravar o contato; tente de novo.');
  }

  #tracking(workspace: typeof workspaces.$inferSelect) {
    return workspace.trackingDomain ? `https://${workspace.trackingDomain}` : this.#deps.publicUrl;
  }

  async send(actor: Actor, input: z.infer<typeof transactionalSendSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'transactional.write', {
      action: 'transactional.send',
      details: { notification: input.notification },
    });
    // Idempotência: a mesma chamada repetida devolve a mesma mensagem, sem novo envio.
    if (input.external_id) {
      const existing = await this.#deps.messages.byExternalId(workspaceId, input.external_id);
      if (existing) return { ...serializeMessage(existing), duplicate: true };
    }
    if (!this.#deps.runtime.adapter) {
      throw problems.badRequest('Nenhum provedor de envio está configurado para esta conta.');
    }
    const notification = await this.#deps.db.query.transactionalNotifications.findFirst({
      where: and(
        eq(transactionalNotifications.workspaceId, workspaceId),
        eq(transactionalNotifications.key, input.notification),
      ),
    });
    if (!notification) throw problems.notFound(`Notificação "${input.notification}" não encontrada.`);
    const { sender, domain } = await this.#deps.senders.resolve(workspaceId, notification.senderId);
    if (domain.status !== 'verified') {
      throw problems.unprocessable(
        `O domínio ${domain.domain} do remetente ainda não foi verificado. Nenhum email sai em nome dele antes disso.`,
      );
    }
    const bytes = input.attachments.reduce((sum, a) => sum + Buffer.byteLength(a.content, 'base64'), 0);
    if (bytes > MAX_ATTACHMENTS_BYTES) throw problems.unprocessable('Os anexos passam de 10 MB no total.');
    const { template, version } = await this.#deps.templates.compiled(workspaceId, notification.templateId);
    await this.#deps.usage.ensureEmailQuota(1);

    const workspace = await this.#deps.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    if (!workspace) throw problems.notFound('Workspace não encontrado.');
    const contactId = await this.#upsertContact(workspaceId, input.contact);
    const contact = (await this.#deps.db.query.contacts.findFirst({ where: eq(contacts.id, contactId) })) ?? null;
    let rendered;
    try {
      rendered = await renderMessage(
        {
          subject: version.subject,
          preheader: version.preheader,
          html: version.compiledHtml,
          text: version.compiledText,
        },
        templateVariables(contact, input.contact.email, input.data, workspace.name),
      );
    } catch (error) {
      if (error instanceof TemplateError) throw templateProblem(error.issues);
      throw error;
    }
    const suppression = await this.#deps.suppressions.stateFor(this.#deps.db, workspaceId, input.contact.email);
    const opens =
      workspace.trackOpens &&
      notification.trackOpens &&
      input.tracking.opens !== false &&
      shouldTrack(contact?.trackOpens, workspace.trackWithoutConsent);
    const clicks =
      workspace.trackClicks &&
      notification.trackClicks &&
      input.tracking.clicks !== false &&
      shouldTrack(contact?.trackClicks, workspace.trackWithoutConsent);
    const attachments: StoredAttachment[] = input.attachments.map((a) => ({
      filename: a.filename,
      content_type: a.content_type,
      content: a.content,
      disposition: a.disposition ?? (a.content_id ? 'inline' : 'attachment'),
      ...(a.content_id ? { content_id: a.content_id } : {}),
    }));
    const { message, created } = await this.#deps.messages.enqueue({
      workspaceId,
      stream: 'transactional',
      contactId,
      toEmail: input.contact.email,
      from: { email: sender.email, name: sender.name },
      replyTo: input.reply_to ?? sender.replyTo ?? null,
      cc: input.cc,
      bcc: input.bcc,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments,
      metadata: input.metadata,
      externalId: input.external_id ?? null,
      notificationId: notification.id,
      templateId: template.id,
      templateVersion: version.version,
      tracking: { opens, clicks, baseUrl: this.#tracking(workspace) },
      ...(suppression.global ? { suppressedReason: `Destinatário suprimido (${suppression.global}).` } : {}),
    });
    const current = created ? await this.#deps.messages.find(workspaceId, message.id) : message;
    return { ...serializeMessage(current), duplicate: !created };
  }

  /** Envio de teste de um template (sem rastreamento, assunto marcado como teste). */
  async sendTemplateTest(actor: Actor, templateId: string, input: z.infer<typeof templateTestSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'templates.write', {
      action: 'templates.test_send',
      targetType: 'template',
      targetId: templateId,
    });
    if (!this.#deps.runtime.adapter) {
      throw problems.badRequest('Nenhum provedor de envio está configurado para esta conta.');
    }
    const { sender, domain } = await this.#deps.senders.resolve(workspaceId, input.sender_id);
    if (domain.status !== 'verified') {
      throw problems.unprocessable(`O domínio ${domain.domain} do remetente ainda não foi verificado.`);
    }
    const { template, version } = await this.#deps.templates.compiled(workspaceId, templateId);
    const workspace = await this.#deps.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const ids: string[] = [];
    for (const to of input.to) {
      let rendered;
      try {
        rendered = await renderMessage(
          {
            subject: version.subject,
            preheader: version.preheader,
            html: version.compiledHtml,
            text: version.compiledText,
          },
          { ...templateVariables(null, to, {}, workspace?.name ?? ''), ...input.variables },
        );
      } catch (error) {
        if (error instanceof TemplateError) throw templateProblem(error.issues);
        throw error;
      }
      const { message } = await this.#deps.messages.enqueue({
        workspaceId,
        stream: 'transactional',
        contactId: null,
        toEmail: to,
        from: { email: sender.email, name: sender.name },
        replyTo: sender.replyTo,
        subject: `[Teste] ${rendered.subject}`,
        html: rendered.html,
        text: rendered.text,
        templateId: template.id,
        templateVersion: version.version,
        metadata: { test: true },
        tracking: { opens: false, clicks: false, baseUrl: this.#deps.publicUrl },
      });
      ids.push(message.id);
    }
    await recordAudit(this.#deps.db, actor, {
      action: 'templates.test_send',
      targetType: 'template',
      targetId: templateId,
      details: { to: input.to },
    });
    return { message_ids: ids };
  }
}
