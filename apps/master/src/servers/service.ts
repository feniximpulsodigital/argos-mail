/**
 * Servidores (VPS com Easypanel; Docker local em dev) e capacidade (Fase 2, tarefa 8). Um servidor
 * acima do limite de RAM ou disco (padrão 80%) não recebe silos novos.
 */
import { uuidv7 } from '@argos/shared/ids';
import { problems, type SecretBox } from '@argos/server-kit';
import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { servers, silos, type ServerCapacity } from '../db/schema.ts';
import type { Orchestrator } from '../orchestrator/types.ts';

export type ServerRow = typeof servers.$inferSelect;

export const createServerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('easypanel'),
    name: z.string().trim().min(1).max(80),
    api_url: z.url({ protocol: /^https?$/ }),
    api_token: z.string().min(10).max(2000),
    backup_storage_provider_id: z.string().max(200).optional(),
    public_ipv4: z.ipv4().nullable().default(null),
    max_memory_pct: z.int().min(10).max(100).default(80),
    max_disk_pct: z.int().min(10).max(100).default(80),
    max_silos: z.int().min(0).max(10_000).nullable().default(null),
  }),
  z.object({
    kind: z.literal('docker_local'),
    name: z.string().trim().min(1).max(80),
    max_memory_pct: z.int().min(10).max(100).default(80),
    max_disk_pct: z.int().min(10).max(100).default(80),
    max_silos: z.int().min(0).max(10_000).nullable().default(null),
  }),
]);
export type CreateServerInput = z.infer<typeof createServerSchema>;

export const updateServerSchema = z.object({
  status: z.enum(['active', 'draining', 'disabled']).optional(),
  max_memory_pct: z.int().min(10).max(100).optional(),
  max_disk_pct: z.int().min(10).max(100).optional(),
  max_silos: z.int().min(0).max(10_000).nullable().optional(),
  api_token: z.string().min(10).max(2000).optional(),
  backup_storage_provider_id: z.string().max(200).nullable().optional(),
  public_ipv4: z.ipv4().nullable().optional(),
});
export type UpdateServerInput = z.infer<typeof updateServerSchema>;

/** Monta o orquestrador de um servidor (decifra o token do Easypanel só na hora do uso). */
export type OrchestratorFactory = (server: ServerRow) => Orchestrator;

export function overCapacity(server: Pick<ServerRow, 'lastCapacity' | 'maxMemoryPct' | 'maxDiskPct'>): string | null {
  const memory = server.lastCapacity?.memoryUsedPct ?? null;
  const disk = server.lastCapacity?.diskUsedPct ?? null;
  if (memory !== null && memory > server.maxMemoryPct) {
    return `memória em ${memory.toFixed(0)}% (limite ${String(server.maxMemoryPct)}%)`;
  }
  if (disk !== null && disk > server.maxDiskPct) {
    return `disco em ${disk.toFixed(0)}% (limite ${String(server.maxDiskPct)}%)`;
  }
  return null;
}

/** Por que o servidor não recebe silos novos (status, limite de silos ou capacidade); nulo se recebe. */
export function unavailableReason(
  server: Pick<ServerRow, 'status' | 'maxSilos' | 'lastCapacity' | 'maxMemoryPct' | 'maxDiskPct'>,
  siloCount: number,
): string | null {
  if (server.status !== 'active') return `servidor em estado ${server.status}`;
  if (server.maxSilos !== null && siloCount >= server.maxSilos) {
    return `limite de ${String(server.maxSilos)} silo(s) atingido`;
  }
  return overCapacity(server);
}

/** Trava única da alocação de silos: escolher e reservar acontecem sem corrida entre execuções. */
const SILO_ALLOCATION_LOCK = 7120004;

export class ServersService {
  readonly #db: Database;
  readonly #secretBox: SecretBox;
  readonly #orchestratorFor: OrchestratorFactory;

  constructor(db: Database, secretBox: SecretBox, orchestratorFor: OrchestratorFactory) {
    this.#db = db;
    this.#secretBox = secretBox;
    this.#orchestratorFor = orchestratorFor;
  }

  orchestratorFor(server: ServerRow): Orchestrator {
    return this.#orchestratorFor(server);
  }

  decryptToken(server: ServerRow): string {
    if (!server.apiTokenEnc) throw problems.unprocessable(`O servidor ${server.name} não tem token de API.`);
    return this.#secretBox.decrypt(server.apiTokenEnc);
  }

  async list(executor: DbExecutor = this.#db) {
    return executor
      .select({
        server: servers,
        silos: sql<number>`(select count(*)::int from ${silos} where ${silos.serverId} = ${servers.id})`,
      })
      .from(servers)
      .orderBy(asc(servers.createdAt));
  }

  async get(id: string): Promise<ServerRow> {
    const server = await this.#db.query.servers.findFirst({ where: eq(servers.id, id) });
    if (!server) throw problems.notFound('Servidor não encontrado.');
    return server;
  }

  async create(actor: Actor, input: CreateServerInput): Promise<ServerRow> {
    await requirePermission(this.#db, actor, 'servers.write', {
      action: 'servers.create',
      details: { name: input.name },
    });
    const id = uuidv7();
    const [row] = await this.#db
      .insert(servers)
      .values({
        id,
        name: input.name,
        kind: input.kind,
        apiUrl: input.kind === 'easypanel' ? input.api_url : null,
        apiTokenEnc: input.kind === 'easypanel' ? this.#secretBox.encrypt(input.api_token) : null,
        backupStorageProviderId: input.kind === 'easypanel' ? (input.backup_storage_provider_id ?? null) : null,
        publicIpv4: input.kind === 'easypanel' ? input.public_ipv4 : null,
        maxMemoryPct: input.max_memory_pct,
        maxDiskPct: input.max_disk_pct,
        maxSilos: input.max_silos,
      })
      .onConflictDoNothing({ target: servers.name })
      .returning();
    if (!row) throw problems.conflict('Já existe um servidor com este nome.');
    await recordAudit(this.#db, actor, {
      action: 'servers.create',
      targetType: 'server',
      targetId: id,
      details: { name: input.name, kind: input.kind },
    });
    return row;
  }

  async update(actor: Actor, id: string, input: UpdateServerInput): Promise<ServerRow> {
    await requirePermission(this.#db, actor, 'servers.write', {
      action: 'servers.update',
      targetType: 'server',
      targetId: id,
    });
    const [row] = await this.#db
      .update(servers)
      .set({
        ...(input.status !== undefined && { status: input.status }),
        ...(input.max_memory_pct !== undefined && { maxMemoryPct: input.max_memory_pct }),
        ...(input.max_disk_pct !== undefined && { maxDiskPct: input.max_disk_pct }),
        ...(input.max_silos !== undefined && { maxSilos: input.max_silos }),
        ...(input.api_token !== undefined && { apiTokenEnc: this.#secretBox.encrypt(input.api_token) }),
        ...(input.public_ipv4 !== undefined && { publicIpv4: input.public_ipv4 }),
        ...(input.backup_storage_provider_id !== undefined && {
          backupStorageProviderId: input.backup_storage_provider_id,
        }),
      })
      .where(eq(servers.id, id))
      .returning();
    if (!row) throw problems.notFound('Servidor não encontrado.');
    await recordAudit(this.#db, actor, {
      action: 'servers.update',
      targetType: 'server',
      targetId: id,
      // Nunca grava o token no audit log, só que ele mudou.
      details: { fields: Object.keys(input) },
    });
    return row;
  }

  /** Mede CPU/RAM/disco pelo orquestrador e guarda a última leitura. */
  async measure(id: string): Promise<ServerCapacity> {
    const server = await this.get(id);
    const capacity = await this.#orchestratorFor(server).capacity();
    await this.#db.update(servers).set({ lastCapacity: capacity }).where(eq(servers.id, id));
    return capacity;
  }

  /**
   * Escolhe o servidor de um silo novo: só servidores ativos e abaixo dos limites de capacidade;
   * entre eles, o de menor uso de memória (ou, sem medição, o com menos silos). Servidores que
   * atingiram o máximo de silos ficam de fora.
   */
  async select(executor: DbExecutor = this.#db): Promise<ServerRow> {
    const candidates = (await this.list(executor)).filter(
      ({ server, silos: count }) => unavailableReason(server, count) === null,
    );
    candidates.sort(
      (a, b) =>
        (a.server.lastCapacity?.memoryUsedPct ?? 0) - (b.server.lastCapacity?.memoryUsedPct ?? 0) || a.silos - b.silos,
    );
    const chosen = candidates[0];
    if (!chosen) {
      throw problems.conflict(
        'Nenhum servidor ativo com capacidade disponível (RAM e disco abaixo do limite e vaga de silo).',
      );
    }
    return chosen.server;
  }

  /**
   * Reserva o servidor de um silo novo dentro da transação `tx`, sob uma trava única: confirma que o
   * servidor preferido (o escolhido antes) ainda tem vaga ou escolhe outro. A trava dura até o commit,
   * então duas execuções simultâneas nunca passam do limite de silos de um servidor.
   */
  async allocate(tx: DbExecutor, preferredId: string): Promise<ServerRow> {
    await tx.execute(sql`select pg_advisory_xact_lock(${SILO_ALLOCATION_LOCK})`);
    const preferred = (await this.list(tx)).find(({ server }) => server.id === preferredId);
    if (preferred && unavailableReason(preferred.server, preferred.silos) === null) return preferred.server;
    return this.select(tx);
  }

  /** Em desenvolvimento, garante um servidor Docker local para os silos de teste. */
  async ensureDockerLocal(name = 'docker-local'): Promise<void> {
    await this.#db
      .insert(servers)
      .values({ id: uuidv7(), name, kind: 'docker_local' })
      .onConflictDoNothing({ target: servers.name });
  }
}
