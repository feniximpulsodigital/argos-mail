/**
 * Versões do engine e rollout (seção 3.7). O master registra cada versão (imagem + número informado
 * pelo `/internal/health`) e leva os silos até ela por cliente ou em ondas. Cada silo é atualizado e
 * conferido pelo health antes do próximo; se não voltar saudável na versão esperada, volta sozinho
 * para a imagem anterior, a onda para e um alerta crítico é aberto. O rollback de um cliente usa a
 * imagem anterior registrada no último rollout que o atualizou.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import type { HealthResponse } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { engineRolloutItems, engineRollouts, engineVersions, silos, tenants } from '../db/schema.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import type { ServersService } from '../servers/service.ts';

export const engineVersionInputSchema = z.object({
  version: z
    .string()
    .trim()
    .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, 'Use o formato 1.4.0 (o mesmo que o engine informa).'),
  image: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .regex(/^[a-z0-9][a-z0-9./_:@-]*$/, 'Imagem Docker inválida.'),
  notes: z.string().trim().max(2000).nullable().optional(),
  is_default: z.boolean().default(false),
});

export const rolloutInputSchema = z
  .object({
    /** Clientes escolhidos (rollout por cliente). */
    tenant_ids: z.array(z.uuid()).min(1).max(1000).optional(),
    /** Próxima onda: os N silos ativos mais antigos que ainda não estão na versão. */
    wave_size: z.int().min(1).max(1000).optional(),
  })
  .refine((v) => (v.tenant_ids === undefined) !== (v.wave_size === undefined), {
    error: 'Informe os clientes (tenant_ids) ou o tamanho da onda (wave_size).',
  });

export type EngineVersionRow = typeof engineVersions.$inferSelect;
export type RolloutRow = typeof engineRollouts.$inferSelect;
export type RolloutItemRow = typeof engineRolloutItems.$inferSelect;
type SiloRow = typeof silos.$inferSelect;

export interface RolloutQueue {
  enqueue(rolloutId: string): Promise<void>;
}

export interface EngineVersionsDeps {
  db: Database;
  pool: pg.Pool;
  clock: Clock;
  servers: ServersService;
  alerts: AlertsService;
  /** Health do engine pela API interna (o mesmo do provisionamento). */
  checkHealth: (silo: SiloRow) => Promise<HealthResponse>;
  /** Quanto esperar cada silo voltar saudável na versão nova. */
  healthTimeoutMs: number;
  healthPollMs: number;
}

const ADVISORY_LOCK_CLASS = 7_120_010;

export class EngineVersionsService {
  readonly #deps: EngineVersionsDeps;
  #queue: RolloutQueue | null = null;

  constructor(deps: EngineVersionsDeps) {
    this.#deps = deps;
  }

  setQueue(queue: RolloutQueue): void {
    this.#queue = queue;
  }

  /** Versões com a contagem de silos em cada imagem. */
  async list() {
    const { db } = this.#deps;
    const versions = await db.select().from(engineVersions).orderBy(desc(engineVersions.createdAt));
    const counts = await db
      .select({ image: silos.engineImage, n: sql<number>`count(*)::int` })
      .from(silos)
      .groupBy(silos.engineImage);
    const byImage = new Map(counts.map((c) => [c.image, c.n]));
    return versions.map((v) => ({ ...v, silos: byImage.get(v.image) ?? 0 }));
  }

  /** Imagem dos silos novos: a versão padrão, se houver. */
  async defaultImage(): Promise<string | null> {
    const [row] = await this.#deps.db
      .select({ image: engineVersions.image })
      .from(engineVersions)
      .where(eq(engineVersions.isDefault, true));
    return row?.image ?? null;
  }

  async create(actor: Actor, input: z.infer<typeof engineVersionInputSchema>): Promise<EngineVersionRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'servers.write', {
      action: 'engine_versions.create',
      details: { version: input.version },
    });
    return db.transaction(async (tx) => {
      if (input.is_default) await tx.update(engineVersions).set({ isDefault: false });
      const id = uuidv7();
      const [row] = await tx
        .insert(engineVersions)
        .values({
          id,
          version: input.version,
          image: input.image,
          notes: input.notes ?? null,
          isDefault: input.is_default,
          createdBy: actor.label,
          createdAt: clock.now(),
        })
        .onConflictDoNothing({ target: engineVersions.version })
        .returning();
      if (!row) throw problems.conflict(`A versão ${input.version} já está registrada.`);
      await recordAudit(tx, actor, {
        action: 'engine_versions.create',
        targetType: 'engine_version',
        targetId: id,
        details: { version: input.version, image: input.image, is_default: input.is_default },
      });
      return row;
    });
  }

  async setDefault(actor: Actor, id: string): Promise<EngineVersionRow> {
    const { db } = this.#deps;
    await requirePermission(db, actor, 'servers.write', {
      action: 'engine_versions.default',
      targetType: 'engine_version',
      targetId: id,
    });
    return db.transaction(async (tx) => {
      const [current] = await tx.select().from(engineVersions).where(eq(engineVersions.id, id)).for('update');
      if (!current) throw problems.notFound('Versão não encontrada.');
      await tx.update(engineVersions).set({ isDefault: false }).where(ne(engineVersions.id, id));
      const [row] = await tx
        .update(engineVersions)
        .set({ isDefault: true })
        .where(eq(engineVersions.id, id))
        .returning();
      await recordAudit(tx, actor, {
        action: 'engine_versions.default',
        targetType: 'engine_version',
        targetId: id,
        details: { version: current.version },
      });
      if (!row) throw new Error('falha ao marcar a versão padrão');
      return row;
    });
  }

  /** Abre um rollout para a versão: clientes escolhidos ou a próxima onda. */
  async startRollout(actor: Actor, versionId: string, input: z.infer<typeof rolloutInputSchema>): Promise<RolloutRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'servers.write', {
      action: 'engine_rollouts.start',
      targetType: 'engine_version',
      targetId: versionId,
    });
    const rollout = await db.transaction(async (tx) => {
      // Um rollout por vez: dois ao mesmo tempo poderiam trocar o mesmo silo em sentidos opostos.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_CLASS})`);
      const [running] = await tx.select().from(engineRollouts).where(eq(engineRollouts.status, 'running'));
      if (running) throw problems.conflict('Já existe um rollout em andamento; espere terminar.');
      const [version] = await tx.select().from(engineVersions).where(eq(engineVersions.id, versionId));
      if (!version) throw problems.notFound('Versão não encontrada.');

      const base = tx
        .select({ tenantId: silos.tenantId, image: silos.engineImage })
        .from(silos)
        .innerJoin(tenants, eq(tenants.id, silos.tenantId))
        .$dynamic();
      const targets = input.tenant_ids
        ? await base.where(inArray(silos.tenantId, input.tenant_ids)).orderBy(asc(silos.createdAt))
        : await base
            .where(and(eq(tenants.status, 'active'), ne(silos.engineImage, version.image)))
            .orderBy(asc(silos.createdAt))
            .limit(input.wave_size ?? 1);
      if (input.tenant_ids && targets.length !== new Set(input.tenant_ids).size) {
        throw problems.unprocessable('Há cliente sem silo na lista.', [
          { path: 'tenant_ids', message: 'Todos os clientes precisam ter silo provisionado.' },
        ]);
      }
      if (targets.length === 0) throw problems.conflict('Todos os silos ativos já estão nesta versão.');

      const id = uuidv7();
      const [created] = await tx
        .insert(engineRollouts)
        .values({ id, kind: 'upgrade', versionId, createdBy: actor.label, createdAt: clock.now() })
        .returning();
      await tx.insert(engineRolloutItems).values(
        targets.map((t, position) => ({
          rolloutId: id,
          tenantId: t.tenantId,
          position,
          previousImage: t.image,
          targetImage: version.image,
          targetVersion: version.version,
        })),
      );
      await recordAudit(tx, actor, {
        action: 'engine_rollouts.start',
        targetType: 'engine_rollout',
        targetId: id,
        details: { version: version.version, silos: targets.length },
      });
      if (!created) throw new Error('falha ao criar o rollout');
      return created;
    });
    await this.#enqueue(rollout.id);
    return rollout;
  }

  /** Volta um cliente para a imagem que ele tinha antes do último rollout que o atualizou. */
  async rollbackTenant(actor: Actor, tenantId: string): Promise<RolloutRow> {
    const { db, clock } = this.#deps;
    await requirePermission(db, actor, 'servers.write', {
      action: 'engine_rollouts.rollback',
      targetType: 'tenant',
      targetId: tenantId,
    });
    const rollout = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_CLASS})`);
      const [running] = await tx.select().from(engineRollouts).where(eq(engineRollouts.status, 'running'));
      if (running) throw problems.conflict('Já existe um rollout em andamento; espere terminar.');
      const [silo] = await tx.select().from(silos).where(eq(silos.tenantId, tenantId));
      if (!silo) throw problems.notFound('Este cliente não tem silo.');
      const [last] = await tx
        .select({ previousImage: engineRolloutItems.previousImage })
        .from(engineRolloutItems)
        .innerJoin(engineRollouts, eq(engineRollouts.id, engineRolloutItems.rolloutId))
        .where(
          and(
            eq(engineRollouts.kind, 'upgrade'),
            eq(engineRolloutItems.tenantId, tenantId),
            eq(engineRolloutItems.status, 'succeeded'),
            eq(engineRolloutItems.targetImage, silo.engineImage),
          ),
        )
        .orderBy(desc(engineRolloutItems.finishedAt))
        .limit(1);
      if (!last || last.previousImage === silo.engineImage) {
        throw problems.conflict('Não há versão anterior registrada para este cliente.');
      }
      const [previousVersion] = await tx
        .select()
        .from(engineVersions)
        .where(eq(engineVersions.image, last.previousImage));
      const id = uuidv7();
      const [created] = await tx
        .insert(engineRollouts)
        .values({
          id,
          kind: 'rollback',
          versionId: previousVersion?.id ?? null,
          createdBy: actor.label,
          createdAt: clock.now(),
        })
        .returning();
      await tx.insert(engineRolloutItems).values({
        rolloutId: id,
        tenantId,
        position: 0,
        previousImage: silo.engineImage,
        targetImage: last.previousImage,
        targetVersion: previousVersion?.version ?? null,
      });
      await recordAudit(tx, actor, {
        action: 'engine_rollouts.rollback',
        targetType: 'tenant',
        targetId: tenantId,
        details: { from: silo.engineImage, to: last.previousImage },
      });
      if (!created) throw new Error('falha ao criar o rollback');
      return created;
    });
    await this.#enqueue(rollout.id);
    return rollout;
  }

  async listRollouts(limit = 20) {
    const { db } = this.#deps;
    const rows = await db
      .select({ rollout: engineRollouts, version: engineVersions.version })
      .from(engineRollouts)
      .leftJoin(engineVersions, eq(engineVersions.id, engineRollouts.versionId))
      .orderBy(desc(engineRollouts.createdAt))
      .limit(limit);
    return rows.map((r) => ({ ...r.rollout, version: r.version }));
  }

  async getRollout(id: string) {
    const { db } = this.#deps;
    const [row] = await db
      .select({ rollout: engineRollouts, version: engineVersions.version })
      .from(engineRollouts)
      .leftJoin(engineVersions, eq(engineVersions.id, engineRollouts.versionId))
      .where(eq(engineRollouts.id, id));
    if (!row) throw problems.notFound('Rollout não encontrado.');
    const items = await db
      .select({ item: engineRolloutItems, slug: tenants.slug })
      .from(engineRolloutItems)
      .innerJoin(tenants, eq(tenants.id, engineRolloutItems.tenantId))
      .where(eq(engineRolloutItems.rolloutId, id))
      .orderBy(asc(engineRolloutItems.position));
    return { ...row.rollout, version: row.version, items: items.map((i) => ({ ...i.item, slug: i.slug })) };
  }

  /** Executa (ou continua) um rollout, um silo por vez; um único executor por advisory lock de sessão. */
  async execute(rolloutId: string): Promise<RolloutRow['status']> {
    const { pool } = this.#deps;
    const client = await pool.connect();
    try {
      const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked', [
        ADVISORY_LOCK_CLASS,
        rolloutId,
      ]);
      if (!lock.rows[0]?.locked) return 'running';
      try {
        return await this.#run(rolloutId);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1, hashtext($2))', [ADVISORY_LOCK_CLASS, rolloutId]);
      }
    } finally {
      client.release();
    }
  }

  // -------------------------------------------------------------------------------------------

  async #enqueue(rolloutId: string): Promise<void> {
    if (!this.#queue) throw new Error('fila de rollout não configurada');
    await this.#queue.enqueue(rolloutId);
  }

  async #run(rolloutId: string): Promise<RolloutRow['status']> {
    const { db, clock } = this.#deps;
    const [rollout] = await db.select().from(engineRollouts).where(eq(engineRollouts.id, rolloutId));
    if (!rollout) throw new Error(`rollout ${rolloutId} não existe`);
    if (rollout.status !== 'running') return rollout.status;
    const items = await db
      .select()
      .from(engineRolloutItems)
      .where(eq(engineRolloutItems.rolloutId, rolloutId))
      .orderBy(asc(engineRolloutItems.position));
    for (const item of items) {
      if (item.status !== 'pending' && item.status !== 'updating') continue;
      const failure = await this.#apply(item);
      if (failure) {
        await db
          .update(engineRolloutItems)
          .set({ status: 'skipped' })
          .where(and(eq(engineRolloutItems.rolloutId, rolloutId), eq(engineRolloutItems.status, 'pending')));
        await db
          .update(engineRollouts)
          .set({ status: 'halted', haltReason: failure, finishedAt: clock.now() })
          .where(eq(engineRollouts.id, rolloutId));
        await this.#deps.alerts.open({
          dedupeKey: `engine_rollout:${rolloutId}`,
          kind: 'engine_rollout_halted',
          severity: 'critical',
          message: `Rollout do engine interrompido: ${failure}`,
          tenantId: item.tenantId,
        });
        return 'halted';
      }
    }
    await db
      .update(engineRollouts)
      .set({ status: 'completed', finishedAt: clock.now() })
      .where(eq(engineRollouts.id, rolloutId));
    return 'completed';
  }

  /** Troca a imagem de um silo e confere o health; devolve a mensagem de falha (já revertida) ou null. */
  async #apply(item: RolloutItemRow): Promise<string | null> {
    const { db, clock, servers } = this.#deps;
    const where = and(eq(engineRolloutItems.rolloutId, item.rolloutId), eq(engineRolloutItems.tenantId, item.tenantId));
    const [silo] = await db.select().from(silos).where(eq(silos.tenantId, item.tenantId));
    if (!silo) {
      await db
        .update(engineRolloutItems)
        .set({ status: 'failed', error: 'silo não existe', finishedAt: clock.now() })
        .where(where);
      return 'silo não existe';
    }
    await db.update(engineRolloutItems).set({ status: 'updating', startedAt: clock.now(), error: null }).where(where);
    const orchestrator = servers.orchestratorFor(await servers.get(silo.serverId));
    const label = silo.projectName;
    let problem: string;
    try {
      await orchestrator.updateEngineImage(silo.projectName, item.targetImage);
      await db.update(silos).set({ engineImage: item.targetImage }).where(eq(silos.tenantId, silo.tenantId));
      const health = await this.#waitHealthy({ ...silo, engineImage: item.targetImage }, item.targetVersion);
      if (health.ok) {
        await db.update(silos).set({ engineVersion: health.version }).where(eq(silos.tenantId, silo.tenantId));
        await db.update(engineRolloutItems).set({ status: 'succeeded', finishedAt: clock.now() }).where(where);
        return null;
      }
      problem = `${label}: ${health.problem}`;
    } catch (error) {
      problem = `${label}: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Reverte para a imagem anterior antes de parar a onda.
    try {
      await orchestrator.updateEngineImage(silo.projectName, item.previousImage);
      await db.update(silos).set({ engineImage: item.previousImage }).where(eq(silos.tenantId, silo.tenantId));
      await db
        .update(engineRolloutItems)
        .set({ status: 'rolled_back', error: problem, finishedAt: clock.now() })
        .where(where);
      return `${problem} (revertido para a imagem anterior)`;
    } catch (error) {
      const message = `${problem}; a reversão também falhou: ${error instanceof Error ? error.message : String(error)}`;
      await db
        .update(engineRolloutItems)
        .set({ status: 'failed', error: message, finishedAt: clock.now() })
        .where(where);
      return message;
    }
  }

  async #waitHealthy(
    silo: SiloRow,
    expectedVersion: string | null,
  ): Promise<{ ok: true; version: string } | { ok: false; problem: string }> {
    const { healthTimeoutMs, healthPollMs } = this.#deps;
    const deadline = Date.now() + healthTimeoutMs;
    let problem: string;
    for (;;) {
      try {
        const health = await this.#deps.checkHealth(silo);
        if (health.status !== 'ok') problem = `health ${health.status}`;
        else if (expectedVersion !== null && health.version !== expectedVersion) {
          problem = `versão ${health.version} no ar (esperada ${expectedVersion})`;
        } else return { ok: true, version: health.version };
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadline) return { ok: false, problem };
      await new Promise((resolve) => setTimeout(resolve, healthPollMs));
    }
  }
}
