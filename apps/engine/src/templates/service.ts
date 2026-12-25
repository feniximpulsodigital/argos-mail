/**
 * Templates (seção 5.5): documento de blocos (editor visual) ou MJML (modo avançado) → HTML, com
 * Liquid. Cada gravação é uma versão nova; a mensagem guarda a versão usada. Erro de Liquid ou de
 * MJML bloqueia a gravação e o envio, e aparece na prévia com a parte e a linha.
 */
import {
  compileTemplate,
  renderMessage,
  TemplateError,
  templateDocumentSchema,
  type CompiledTemplate,
  type TemplateIssue,
} from '@argos/email';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, asc, count, desc, eq, ilike, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { templates, templateVersions, transactionalNotifications } from '../db/schema.ts';

const contentShape = {
  subject: z.string().trim().min(1).max(300),
  preheader: z.string().max(300).default(''),
  editor: z.enum(['blocks', 'mjml']),
  document: templateDocumentSchema.optional(),
  mjml: z.string().min(1).max(500_000).optional(),
  text: z.string().max(200_000).nullable().optional(),
};

function requireContent(value: { editor: 'blocks' | 'mjml'; document?: unknown; mjml?: string | undefined }) {
  return value.editor === 'blocks' ? value.document !== undefined : value.mjml !== undefined;
}
const contentError = { error: 'Envie o documento de blocos (editor "blocks") ou o MJML (editor "mjml").' };

export const templateContentSchema = z.object(contentShape).refine(requireContent, contentError);
export const templateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    category: z.enum(['marketing', 'transactional', 'system']),
    ...contentShape,
  })
  .refine(requireContent, contentError);
export const templateUpdateSchema = z
  .object({ name: z.string().trim().min(1).max(120).optional(), ...contentShape })
  .refine(requireContent, contentError);
export const templateQuerySchema = z.object({
  category: z.enum(['marketing', 'transactional', 'system']).optional(),
  q: z.string().trim().max(120).optional(),
});
export const previewSchema = z.object({
  template_id: z.uuid().optional(),
  version: z.coerce.number().int().min(1).optional(),
  /** Conteúdo ainda não gravado (editor aberto). */
  content: templateContentSchema.optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
});

type TemplateContent = z.infer<typeof templateContentSchema>;
type TemplateRow = typeof templates.$inferSelect;
type VersionRow = typeof templateVersions.$inferSelect;

/** Variáveis de exemplo da prévia (o envio real usa o contato e os dados da chamada). */
export const SAMPLE_VARIABLES = {
  contact: { email: 'maria@exemplo.com.br', first_name: 'Maria', last_name: 'Souza', custom: {} },
  data: {},
  workspace: { name: 'Minha empresa' },
};

function issuesOf(error: unknown): TemplateIssue[] | null {
  return error instanceof TemplateError ? [...error.issues] : null;
}

/** 422 com a lista de problemas do template (parte e linha). */
export function templateProblem(issues: readonly TemplateIssue[]) {
  return problems.unprocessable(
    'O template tem erros e não pode ser usado até serem corrigidos.',
    issues.map((issue) => ({
      path: issue.part,
      message: issue.line ? `Linha ${String(issue.line)}: ${issue.message}` : issue.message,
    })),
  );
}

async function compileContent(content: TemplateContent): Promise<CompiledTemplate> {
  try {
    return await compileTemplate({
      subject: content.subject,
      preheader: content.preheader,
      ...(content.editor === 'blocks' && content.document ? { document: content.document } : {}),
      ...(content.editor === 'mjml' && content.mjml ? { mjml: content.mjml } : {}),
      text: content.text ?? null,
    });
  } catch (error) {
    const issues = issuesOf(error);
    if (issues) throw templateProblem(issues);
    throw error;
  }
}

export function serializeTemplate(row: TemplateRow, version?: VersionRow) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    current_version: row.currentVersion,
    ...(version
      ? {
          subject: version.subject,
          preheader: version.preheader,
          editor: version.editor,
          document: version.document,
          mjml: version.mjml,
          text: version.text,
        }
      : {}),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export class TemplatesService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async #find(workspaceId: string, id: string): Promise<TemplateRow> {
    const row = await this.#db.query.templates.findFirst({
      where: and(eq(templates.id, id), eq(templates.workspaceId, workspaceId), isNull(templates.archivedAt)),
    });
    if (!row) throw problems.notFound('Template não encontrado.');
    return row;
  }

  async #version(templateId: string, version: number): Promise<VersionRow> {
    const row = await this.#db.query.templateVersions.findFirst({
      where: and(eq(templateVersions.templateId, templateId), eq(templateVersions.version, version)),
    });
    if (!row) throw problems.notFound('Versão do template não encontrada.');
    return row;
  }

  /** Uma versão já gravada (as campanhas congelam a versão no início do envio). */
  versionRow(templateId: string, version: number): Promise<VersionRow> {
    return this.#version(templateId, version);
  }

  /** Versão atual compilada, para o envio. */
  async compiled(workspaceId: string, id: string): Promise<{ template: TemplateRow; version: VersionRow }> {
    const template = await this.#find(workspaceId, id);
    return { template, version: await this.#version(id, template.currentVersion) };
  }

  async list(actor: Actor, query: z.infer<typeof templateQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'templates.read');
    const rows = await this.#db
      .select()
      .from(templates)
      .where(
        and(
          eq(templates.workspaceId, workspaceId),
          isNull(templates.archivedAt),
          query.category ? eq(templates.category, query.category) : undefined,
          query.q ? ilike(templates.name, `%${query.q.replace(/[%_\\]/g, '\\$&')}%`) : undefined,
        ),
      )
      .orderBy(asc(templates.name));
    return rows.map((row) => serializeTemplate(row));
  }

  async get(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'templates.read');
    const { template, version } = await this.compiled(workspaceId, id);
    return serializeTemplate(template, version);
  }

  async versions(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'templates.read');
    await this.#find(workspaceId, id);
    const rows = await this.#db
      .select({
        version: templateVersions.version,
        subject: templateVersions.subject,
        editor: templateVersions.editor,
        createdAt: templateVersions.createdAt,
      })
      .from(templateVersions)
      .where(eq(templateVersions.templateId, id))
      .orderBy(desc(templateVersions.version));
    return rows.map((row) => ({ ...row, createdAt: undefined, created_at: row.createdAt.toISOString() }));
  }

  async create(actor: Actor, input: z.infer<typeof templateInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'templates.write', {
      action: 'templates.create',
      details: { name: input.name },
    });
    const compiled = await compileContent(input);
    const now = this.#clock.now();
    const id = uuidv7();
    const row = await this.#db.transaction(async (tx) => {
      const [created] = await tx
        .insert(templates)
        .values({ id, workspaceId, name: input.name, category: input.category, createdAt: now, updatedAt: now })
        .returning();
      await tx.insert(templateVersions).values(this.#versionValues(id, 1, input, compiled, actor));
      return created;
    });
    if (!row) throw new Error('falha ao criar o template');
    await recordAudit(this.#db, actor, { action: 'templates.create', targetType: 'template', targetId: id });
    return this.get(actor, id);
  }

  #versionValues(
    templateId: string,
    version: number,
    content: TemplateContent,
    compiled: CompiledTemplate,
    actor: Actor,
  ) {
    return {
      id: uuidv7(),
      templateId,
      version,
      subject: content.subject,
      preheader: content.preheader,
      editor: content.editor,
      document: content.editor === 'blocks' ? (content.document ?? null) : null,
      mjml: content.editor === 'mjml' ? (content.mjml ?? null) : null,
      text: content.text?.trim() ? content.text : null,
      compiledHtml: compiled.html,
      compiledText: compiled.text,
      createdByUserId: actor.kind === 'user' ? actor.userId : null,
      createdAt: this.#clock.now(),
    };
  }

  async update(actor: Actor, id: string, input: z.infer<typeof templateUpdateSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'templates.write', {
      action: 'templates.update',
      targetType: 'template',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    const compiled = await compileContent(input);
    await this.#db.transaction(async (tx) => {
      // Trava a linha: duas gravações simultâneas não geram o mesmo número de versão.
      const [locked] = await tx.select().from(templates).where(eq(templates.id, id)).for('update');
      if (!locked) throw problems.notFound('Template não encontrado.');
      const next = locked.currentVersion + 1;
      await tx.insert(templateVersions).values(this.#versionValues(id, next, input, compiled, actor));
      await tx
        .update(templates)
        .set({ currentVersion: next, ...(input.name ? { name: input.name } : {}), updatedAt: this.#clock.now() })
        .where(eq(templates.id, id));
    });
    await recordAudit(this.#db, actor, { action: 'templates.update', targetType: 'template', targetId: id });
    return this.get(actor, id);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#db, actor, 'templates.write', {
      action: 'templates.delete',
      targetType: 'template',
      targetId: id,
    });
    await this.#find(workspaceId, id);
    const [inUse] = await this.#db
      .select({ n: count() })
      .from(transactionalNotifications)
      .where(eq(transactionalNotifications.templateId, id));
    if ((inUse?.n ?? 0) > 0) throw problems.conflict('Este template é usado por notificações transacionais.');
    // Arquiva (as mensagens antigas continuam apontando a versão usada).
    await this.#db.update(templates).set({ archivedAt: this.#clock.now() }).where(eq(templates.id, id));
    await recordAudit(this.#db, actor, { action: 'templates.delete', targetType: 'template', targetId: id });
  }

  /** Prévia: compila e renderiza; erros voltam na resposta (não como 422), para o editor mostrar. */
  async preview(actor: Actor, input: z.infer<typeof previewSchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'templates.read');
    const variables = { ...SAMPLE_VARIABLES, ...input.variables };
    let compiled: CompiledTemplate;
    try {
      if (input.content) {
        compiled = await compileTemplate({
          subject: input.content.subject,
          preheader: input.content.preheader,
          ...(input.content.editor === 'blocks' && input.content.document ? { document: input.content.document } : {}),
          ...(input.content.editor === 'mjml' && input.content.mjml ? { mjml: input.content.mjml } : {}),
          text: input.content.text ?? null,
        });
      } else if (input.template_id) {
        const template = await this.#find(workspaceId, input.template_id);
        const version = await this.#version(template.id, input.version ?? template.currentVersion);
        compiled = {
          subject: version.subject,
          preheader: version.preheader,
          html: version.compiledHtml,
          text: version.compiledText,
        };
      } else {
        throw problems.unprocessable('Informe o template ou o conteúdo para a prévia.');
      }
      const rendered = await renderMessage(compiled, variables);
      return { ok: true, subject: rendered.subject, html: rendered.html, text: rendered.text, errors: [] };
    } catch (error) {
      const issues = issuesOf(error);
      if (!issues) throw error;
      return {
        ok: false,
        subject: null,
        html: null,
        text: null,
        errors: issues.map((issue) => ({ part: issue.part, message: issue.message, line: issue.line ?? null })),
      };
    }
  }
}
