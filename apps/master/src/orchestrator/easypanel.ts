/**
 * Orquestrador de produção sobre a API do Easypanel (ADR-0004; detalhes e pontos a confirmar em
 * docs/integracoes/easypanel.md). Cada silo é um projeto `t-<slug>` com dois serviços: `db`
 * (Postgres 18) e `engine` (a imagem do engine).
 *
 * A especificação da API não descreve as respostas, então elas são lidas de forma tolerante.
 */
import type { ServerCapacity } from '../db/schema.ts';
import {
  ENGINE_INTERNAL_PORT,
  ENGINE_PUBLIC_PORT,
  OrchestratorError,
  SILO_DATABASE_NAME,
  SILO_DATABASE_USER,
  SILO_POSTGRES_IMAGE,
  toDotEnv,
  type Orchestrator,
  type SiloSpec,
} from './types.ts';

export const DB_SERVICE = 'db';
export const ENGINE_SERVICE = 'engine';

export interface EasypanelOptions {
  /** Base da API, ex.: `https://painel.exemplo.com/api`. */
  apiUrl: string;
  token: string;
  /** Destino S3 de backups cadastrado no Easypanel; sem ele o backup não é agendado. */
  backupStorageProviderId?: string | null;
  /** Resolvedor de certificado do Traefik do Easypanel (a confirmar; vazio = padrão do painel). */
  certificateResolver?: string;
  /** Emissor do certificado dos domínios próprios dos clientes (padrão: o do Easypanel, vazio). */
  customDomainCertificateResolver?: string;
  /** Credenciais do registry da imagem do engine (GHCR privado). */
  registry?: { username: string; password: string } | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Resources = { cpuLimit: number; cpuReservation: number; memoryLimit: number; memoryReservation: number };

/** CPU em núcleos e memória em MB (unidades a confirmar; ver a documentação da integração). */
function toResources(limits: { cpu: number; memory_mb: number }): Resources {
  return {
    cpuLimit: limits.cpu,
    cpuReservation: Math.round((limits.cpu / 2) * 100) / 100,
    memoryLimit: limits.memory_mb,
    memoryReservation: Math.round(limits.memory_mb / 2),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberAt(value: unknown, ...path: string[]): number | null {
  let current: unknown = value;
  for (const key of path) current = asRecord(current)?.[key];
  if (typeof current === 'number' && Number.isFinite(current)) return current;
  if (typeof current === 'string' && current.trim() !== '' && Number.isFinite(Number(current))) return Number(current);
  return null;
}

export class EasypanelOrchestrator implements Orchestrator {
  readonly kind = 'easypanel';
  readonly #options: EasypanelOptions;
  readonly #fetch: typeof fetch;

  constructor(options: EasypanelOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  async ensureProject(spec: SiloSpec): Promise<void> {
    if (await this.#exists('inspectProject', { projectName: spec.projectName })) return;
    await this.#post('createProject', { name: spec.projectName });
  }

  async ensureDatabase(spec: SiloSpec): Promise<void> {
    const service = { projectName: spec.projectName, serviceName: DB_SERVICE };
    const resources = toResources(spec.resources.database);
    if (await this.#exists('inspectPostgresService', service)) {
      await this.#post('updatePostgresResources', { ...service, resources });
    } else {
      await this.#post('createPostgresService', {
        ...service,
        image: SILO_POSTGRES_IMAGE,
        databaseName: SILO_DATABASE_NAME,
        user: SILO_DATABASE_USER,
        password: spec.databasePassword,
        resources,
      });
      await this.#scheduleBackup(spec);
    }
  }

  databaseUrl(spec: SiloSpec): string {
    const password = encodeURIComponent(spec.databasePassword);
    return `postgres://${SILO_DATABASE_USER}:${password}@${spec.projectName}_${DB_SERVICE}:5432/${SILO_DATABASE_NAME}`;
  }

  /** Backup diário no S3 pelo recurso nativo do Easypanel (seção 3.7), agendado na criação do banco. */
  async #scheduleBackup(spec: SiloSpec): Promise<void> {
    if (this.#options.backupStorageProviderId) {
      await this.#post('createDatabaseBackup', {
        databaseName: SILO_DATABASE_NAME,
        enabled: true,
        schedule: '0 3 * * *',
        retention: 14,
        storageProviderId: this.#options.backupStorageProviderId,
        storageProviderPath: `silos/${spec.projectName}`,
        serviceName: DB_SERVICE,
        projectName: spec.projectName,
      });
    }
  }

  /**
   * Backup sob demanda: acha o backup agendado do banco do silo (`listDatabaseBackups`) e o executa
   * (`runDatabaseBackup`). O formato da lista não tem schema no openapi.json: usa só o `id` de cada item.
   */
  async runBackup(projectName: string): Promise<void> {
    const list = await this.#get('listDatabaseBackups', { projectName, serviceName: DB_SERVICE });
    const id = (Array.isArray(list) ? list : [])
      .map(asRecord)
      .map((item) => item?.['id'])
      .find((value): value is string => typeof value === 'string' && value.length > 0);
    if (!id) {
      throw new OrchestratorError(
        'Este silo não tem backup agendado no Easypanel (configure o destino S3 do servidor e reprovisione).',
      );
    }
    await this.#post('runDatabaseBackup', { id });
  }

  async ensureEngine(spec: SiloSpec): Promise<void> {
    const service = { projectName: spec.projectName, serviceName: ENGINE_SERVICE };
    const env = toDotEnv({ ...spec.engineEnv, DATABASE_URL: this.databaseUrl(spec) });
    const resources = toResources(spec.resources.engine);
    const registry = this.#options.registry;
    if (await this.#exists('inspectAppService', service)) {
      await this.#post('updateAppSourceImage', {
        ...service,
        image: spec.engineImage,
        ...(registry ? { username: registry.username, password: registry.password } : {}),
      });
      await this.#post('updateAppEnv', { ...service, env });
      await this.#post('updateAppResources', { ...service, resources });
    } else {
      await this.#post('createAppService', {
        ...service,
        source: {
          type: 'image',
          image: spec.engineImage,
          ...(registry ? { username: registry.username, password: registry.password } : {}),
        },
        env,
        resources,
        deploy: { replicas: 1, zeroDowntime: true },
      });
    }
    await this.#post('deployAppService', service);
  }

  async ensureDomain(spec: SiloSpec): Promise<{ publicUrl: string }> {
    const publicUrl = `https://${spec.publicHost}`;
    const domains = await this.#get('listDomains', { projectName: spec.projectName, serviceName: ENGINE_SERVICE });
    const list = Array.isArray(domains) ? domains : [];
    if (list.some((domain) => asRecord(domain)?.['host'] === spec.publicHost)) return { publicUrl };
    await this.#post('createDomain', {
      id: `${spec.projectName}-public`,
      host: spec.publicHost,
      https: true,
      path: '/',
      wildcard: false,
      middlewares: [],
      certificateResolver: this.#options.certificateResolver ?? '',
      destinationType: 'service',
      serviceDestination: {
        projectName: spec.projectName,
        serviceName: ENGINE_SERVICE,
        port: ENGINE_PUBLIC_PORT,
        protocol: 'http',
        path: '/',
      },
    });
    return { publicUrl };
  }

  async setCustomDomain(projectName: string, host: string | null): Promise<void> {
    const id = `${projectName}-console`;
    const domains = await this.#get('listDomains', { projectName, serviceName: ENGINE_SERVICE });
    const current = (Array.isArray(domains) ? domains : []).map(asRecord).find((d) => d?.['id'] === id);
    if (current?.['host'] === host) return;
    if (current) await this.#post('deleteDomain', { id });
    if (host === null) return;
    await this.#post('createDomain', {
      id,
      host,
      https: true,
      path: '/',
      wildcard: false,
      middlewares: [],
      // O certificado curinga não cobre o domínio do cliente: vale o emissor padrão (desafio HTTP).
      certificateResolver: this.#options.customDomainCertificateResolver ?? '',
      destinationType: 'service',
      serviceDestination: {
        projectName,
        serviceName: ENGINE_SERVICE,
        port: ENGINE_PUBLIC_PORT,
        protocol: 'http',
        path: '/',
      },
    });
  }

  internalUrl(spec: SiloSpec): Promise<string> {
    return Promise.resolve(`http://${spec.projectName}_${ENGINE_SERVICE}:${String(ENGINE_INTERNAL_PORT)}`);
  }

  async startEngine(projectName: string): Promise<void> {
    await this.#post('startAppService', { projectName, serviceName: ENGINE_SERVICE });
  }

  async stopEngine(projectName: string): Promise<void> {
    await this.#post('stopAppService', { projectName, serviceName: ENGINE_SERVICE });
  }

  async restartEngine(projectName: string): Promise<void> {
    await this.#post('restartAppService', { projectName, serviceName: ENGINE_SERVICE });
  }

  async updateEngineImage(projectName: string, image: string): Promise<void> {
    const service = { projectName, serviceName: ENGINE_SERVICE };
    const registry = this.#options.registry;
    await this.#post('updateAppSourceImage', {
      ...service,
      image,
      ...(registry ? { username: registry.username, password: registry.password } : {}),
    });
    await this.#post('deployAppService', service);
  }

  async destroy(projectName: string): Promise<void> {
    if (!(await this.#exists('inspectProject', { projectName }))) return;
    await this.#post('destroyProject', { name: projectName });
  }

  async capacity(): Promise<ServerCapacity> {
    const stats = await this.#get('getLegacyMonitorSystemStats', {});
    const memoryTotal = numberAt(stats, 'memInfo', 'totalMemMb');
    return {
      memoryUsedPct: numberAt(stats, 'memInfo', 'usedMemPercentage'),
      diskUsedPct: numberAt(stats, 'diskInfo', 'usedPercentage'),
      cpuUsedPct: numberAt(stats, 'cpuInfo', 'usedPercentage'),
      memoryTotalMb: memoryTotal,
      measuredAt: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------------------------------------

  async #request(method: 'GET' | 'POST', operation: string, payload: Record<string, unknown>): Promise<Response> {
    const base = this.#options.apiUrl.replace(/\/+$/, '');
    let url = `${base}/${operation}`;
    if (method === 'GET') {
      const query = new URLSearchParams(Object.entries(payload).map(([key, value]) => [key, String(value)])).toString();
      if (query) url += `?${query}`;
    }
    try {
      return await this.#fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.#options.token}`,
          accept: 'application/json',
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 60_000),
      });
    } catch (error) {
      throw new OrchestratorError(`Easypanel inacessível em ${operation}: ${(error as Error).message}`);
    }
  }

  async #read(response: Response, operation: string): Promise<unknown> {
    const text = await response.text();
    if (!response.ok) {
      throw new OrchestratorError(
        `Easypanel recusou ${operation} (HTTP ${String(response.status)}): ${text.slice(0, 300)}`,
      );
    }
    if (text === '') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  async #post(operation: string, body: Record<string, unknown>): Promise<unknown> {
    return this.#read(await this.#request('POST', operation, body), operation);
  }

  async #get(operation: string, query: Record<string, unknown>): Promise<unknown> {
    return this.#read(await this.#request('GET', operation, query), operation);
  }

  /** `inspect*` com 404 (ou 400 "não encontrado") significa que o recurso ainda não existe. */
  async #exists(operation: string, query: Record<string, unknown>): Promise<boolean> {
    const response = await this.#request('GET', operation, query);
    if (response.status === 404 || response.status === 400) {
      await response.body?.cancel();
      return false;
    }
    await this.#read(response, operation);
    return true;
  }
}
