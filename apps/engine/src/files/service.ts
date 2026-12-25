/**
 * Gerenciador de arquivos (seção 5.13): imagens e documentos usados nos templates e na marca.
 *
 * Fluxo: o console pede um upload (nome, tipo, tamanho) → o service confere o tipo e a cota do plano
 * (`file_storage_mb`), grava o arquivo como `pending` e devolve uma URL pré-assinada → o navegador
 * envia direto ao bucket → o console confirma → o service confere no bucket (HEAD) o tamanho real
 * (a assinatura não garante o tamanho) e só então o arquivo fica `ready`. Pendentes abandonados são
 * apagados no job diário.
 *
 * O link público (`/f/<id>/<nome>`) é estável: redireciona para a CDN (se configurada) ou para uma
 * URL de leitura pré-assinada e curta. Assim o email guarda um link que não vence.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { problems } from '@argos/server-kit';
import { and, desc, eq, ilike, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { actorLabel, type Actor } from '../access/permissions.ts';
import { assertCan, recordAudit, requirePermission, workspaceOf } from '../access/audit.ts';
import type { Database } from '../db/client.ts';
import { files } from '../db/schema.ts';
import type { UsageService } from '../usage/service.ts';
import type { ObjectStore } from './store.ts';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const UPLOAD_TTL_SECONDS = 15 * 60;
const DOWNLOAD_TTL_SECONDS = 10 * 60;

/** Tipos aceitos (nada executável nem HTML: o bucket pode servir direto ao navegador). */
export const ALLOWED_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/pdf',
  'text/csv',
  'text/plain',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export const uploadInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  content_type: z.string().trim().toLowerCase().max(120),
  size_bytes: z.int().min(1).max(MAX_FILE_BYTES),
});

export const fileQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type FileRow = typeof files.$inferSelect;

/** Nome seguro para a chave e a URL: sem barras, sem caracteres de controle, minúsculas. */
export function safeFileName(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100);
  return base.length > 0 ? base : 'arquivo';
}

export interface FilesDeps {
  db: Database;
  clock: Clock;
  usage: UsageService;
  /** Nulo = armazenamento não configurado (o recurso responde 503). */
  store: ObjectStore | null;
  publicUrl: string;
  /** Prefixo das chaves no bucket (o tenant, num bucket compartilhado). */
  keyPrefix: string;
  /** CDN opcional na frente do bucket: o link público aponta para ela. */
  cdnBaseUrl: string | null;
}

export class FilesService {
  readonly #deps: FilesDeps;

  constructor(deps: FilesDeps) {
    this.#deps = deps;
  }

  get enabled(): boolean {
    return this.#deps.store !== null;
  }

  #store(): ObjectStore {
    if (!this.#deps.store) {
      throw problems.serviceUnavailable('O armazenamento de arquivos não está configurado neste ambiente.');
    }
    return this.#deps.store;
  }

  #serialize(row: FileRow) {
    return {
      id: row.id,
      name: row.name,
      content_type: row.contentType,
      size_bytes: row.sizeBytes,
      status: row.status,
      url: `${this.#deps.publicUrl}/f/${row.id}/${safeFileName(row.name)}`,
      created_at: row.createdAt.toISOString(),
    };
  }

  /** Bytes ocupados na conta (todos os workspaces), contando os uploads em andamento. */
  async #usedBytes(executor: Pick<Database, 'select'> = this.#deps.db): Promise<number> {
    const [row] = await executor.select({ total: sql<string>`coalesce(sum(${files.sizeBytes}), 0)` }).from(files);
    return Number(row?.total ?? 0);
  }

  async #quotaBytes(): Promise<number | null> {
    const settings = await this.#deps.usage.settings();
    const mb = settings?.limits.file_storage_mb ?? null;
    return mb === null ? null : mb * 1024 * 1024;
  }

  async list(actor: Actor, query: z.infer<typeof fileQuerySchema>) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'templates.read');
    const rows = await this.#deps.db
      .select()
      .from(files)
      .where(
        and(
          eq(files.workspaceId, workspaceId),
          eq(files.status, 'ready'),
          query.q ? ilike(files.name, `%${query.q.replace(/[%_\\]/g, '\\$&')}%`) : undefined,
          query.cursor ? lt(files.id, query.cursor) : undefined,
        ),
      )
      .orderBy(desc(files.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const quota = await this.#quotaBytes();
    return {
      data: page.map((r) => this.#serialize(r)),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
      storage: { used_bytes: await this.#usedBytes(), limit_bytes: quota, enabled: this.enabled },
    };
  }

  async createUpload(actor: Actor, input: z.infer<typeof uploadInputSchema>) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'templates.write', {
      action: 'files.upload',
      details: { name: input.name, size_bytes: input.size_bytes },
    });
    const store = this.#store();
    if (!ALLOWED_TYPES.has(input.content_type)) {
      throw problems.unprocessable(`Tipo de arquivo não aceito (${input.content_type}).`, [
        {
          path: 'content_type',
          message: 'Envie imagens (PNG, JPG, GIF, WebP, SVG), PDF, CSV, TXT, ZIP, DOCX ou XLSX.',
        },
      ]);
    }
    const quota = await this.#quotaBytes();
    const id = uuidv7();
    const objectKey = `${this.#deps.keyPrefix}/${workspaceId}/${id}/${safeFileName(input.name)}`;
    const now = this.#deps.clock.now();
    const row = await this.#deps.db.transaction(async (tx) => {
      if (quota !== null) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7120311)`);
        const used = await this.#usedBytes(tx);
        if (used + input.size_bytes > quota) {
          throw problems.planLimit(
            'file_storage_mb',
            `O plano permite ${String(Math.round(quota / 1024 / 1024))} MB de arquivos e a conta já usa ${(used / 1024 / 1024).toFixed(1)} MB. Apague arquivos ou troque de plano.`,
            quota / 1024 / 1024,
          );
        }
      }
      const [created] = await tx
        .insert(files)
        .values({
          id,
          workspaceId,
          objectKey,
          name: input.name,
          contentType: input.content_type,
          sizeBytes: input.size_bytes,
          status: 'pending',
          createdBy: actorLabel(actor),
          createdAt: now,
        })
        .returning();
      if (!created) throw new Error('falha ao gravar o arquivo');
      return created;
    });
    const upload = await store.presignUpload(objectKey, input.content_type, UPLOAD_TTL_SECONDS);
    return {
      file: this.#serialize(row),
      upload: { ...upload, expires_at: new Date(now.getTime() + UPLOAD_TTL_SECONDS * 1000).toISOString() },
    };
  }

  /** Depois do upload: confere o objeto no bucket e libera o arquivo. */
  async confirm(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'templates.write', {
      action: 'files.confirm',
      targetType: 'file',
      targetId: id,
    });
    const store = this.#store();
    const row = await this.#find(workspaceId, id);
    if (row.status === 'ready') return this.#serialize(row);
    const object = await store.head(row.objectKey);
    if (!object) throw problems.conflict('O envio do arquivo ainda não terminou (nada chegou ao armazenamento).');
    const tooBig = object.size > row.sizeBytes || object.size > MAX_FILE_BYTES;
    const wrongType = object.contentType !== null && object.contentType.toLowerCase() !== row.contentType;
    if (tooBig || wrongType) {
      await store.remove(row.objectKey);
      await this.#deps.db.delete(files).where(eq(files.id, id));
      throw problems.unprocessable(
        tooBig
          ? 'O arquivo enviado é maior do que o informado. Envie de novo.'
          : 'O tipo do arquivo enviado não confere com o informado. Envie de novo.',
      );
    }
    const [ready] = await this.#deps.db
      .update(files)
      .set({ status: 'ready', sizeBytes: object.size, confirmedAt: this.#deps.clock.now() })
      .where(eq(files.id, id))
      .returning();
    await recordAudit(this.#deps.db, actor, {
      action: 'files.upload',
      targetType: 'file',
      targetId: id,
      details: { name: row.name, size_bytes: object.size },
    });
    return this.#serialize(ready ?? row);
  }

  async remove(actor: Actor, id: string) {
    const workspaceId = workspaceOf(actor);
    await requirePermission(this.#deps.db, actor, 'templates.write', {
      action: 'files.delete',
      targetType: 'file',
      targetId: id,
    });
    const row = await this.#find(workspaceId, id);
    await this.#store().remove(row.objectKey);
    await this.#deps.db.delete(files).where(eq(files.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'files.delete',
      targetType: 'file',
      targetId: id,
      details: { name: row.name },
    });
  }

  async #find(workspaceId: string, id: string): Promise<FileRow> {
    const row = await this.#deps.db.query.files.findFirst({
      where: and(eq(files.id, id), eq(files.workspaceId, workspaceId)),
    });
    if (!row) throw problems.notFound('Arquivo não encontrado.');
    return row;
  }

  /** Link público estável: para onde redirecionar (nulo = não existe). */
  async publicLocation(id: string): Promise<string | null> {
    if (!this.#deps.store) return null;
    const row = await this.#deps.db.query.files.findFirst({ where: and(eq(files.id, id), eq(files.status, 'ready')) });
    if (!row) return null;
    if (this.#deps.cdnBaseUrl) return `${this.#deps.cdnBaseUrl.replace(/\/+$/, '')}/${encodeURI(row.objectKey)}`;
    return this.#deps.store.presignDownload(row.objectKey, DOWNLOAD_TTL_SECONDS);
  }

  /** Job diário: uploads que nunca foram confirmados (mais de 1 dia) somem do bucket e do banco. */
  async purgeAbandoned(): Promise<number> {
    if (!this.#deps.store) return 0;
    const before = new Date(this.#deps.clock.now().getTime() - 86_400_000);
    const rows = await this.#deps.db
      .select()
      .from(files)
      .where(and(eq(files.status, 'pending'), lt(files.createdAt, before)))
      .limit(500);
    for (const row of rows) await this.#deps.store.remove(row.objectKey);
    if (rows.length > 0) {
      await this.#deps.db.delete(files).where(
        inArray(
          files.id,
          rows.map((r) => r.id),
        ),
      );
    }
    return rows.length;
  }
}
