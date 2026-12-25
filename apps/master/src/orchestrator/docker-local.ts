/**
 * Orquestrador de desenvolvimento e testes (ADR-0004): sobe silos reais no Docker local.
 *
 * Por silo: uma rede própria `t-<slug>`, um Postgres 18 (`t-<slug>-db`, com volume) e o engine
 * (`t-<slug>-engine`). O engine também entra na rede do Traefik de dev (`argos-dev`), com labels
 * que roteiam `<slug>.localhost` para a porta pública. A porta interna (3001) é publicada só em
 * 127.0.0.1, para o master rodando no host conseguir chamar a API interna.
 */
import Docker from 'dockerode';
import type { ServerCapacity } from '../db/schema.ts';
import {
  ENGINE_INTERNAL_PORT,
  ENGINE_PUBLIC_PORT,
  OrchestratorError,
  SILO_DATABASE_NAME,
  SILO_DATABASE_USER,
  SILO_POSTGRES_IMAGE,
  type Orchestrator,
  type SiloSpec,
} from './types.ts';

export const SILO_LABEL = 'br.com.argosmail.silo';
const INTERNAL_PORT_KEY = `${String(ENGINE_INTERNAL_PORT)}/tcp`;

export interface DockerLocalOptions {
  docker?: Docker;
  /** Rede do Traefik de dev (compose `infra/dev`). */
  routerNetwork?: string;
  publicScheme?: 'http' | 'https';
}

function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: number } | null)?.statusCode === 404;
}

function isConflict(error: unknown): boolean {
  return (error as { statusCode?: number } | null)?.statusCode === 409;
}

export class DockerLocalOrchestrator implements Orchestrator {
  readonly kind = 'docker_local';
  readonly #docker: Docker;
  readonly #routerNetwork: string;
  readonly #scheme: 'http' | 'https';

  constructor(options: DockerLocalOptions = {}) {
    this.#docker = options.docker ?? new Docker();
    this.#routerNetwork = options.routerNetwork ?? 'argos-dev';
    this.#scheme = options.publicScheme ?? 'http';
  }

  async ensureProject(spec: SiloSpec): Promise<void> {
    try {
      await this.#docker.getNetwork(spec.projectName).inspect();
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.#docker.createNetwork({
        Name: spec.projectName,
        Driver: 'bridge',
        Labels: { [SILO_LABEL]: spec.projectName },
      });
    }
  }

  async ensureDatabase(spec: SiloSpec): Promise<void> {
    const name = `${spec.projectName}-db`;
    await this.#ensureImage(SILO_POSTGRES_IMAGE);
    const existing = await this.#inspect(name);
    if (!existing) {
      await this.#docker.createContainer({
        name,
        Image: SILO_POSTGRES_IMAGE,
        Env: [
          `POSTGRES_USER=${SILO_DATABASE_USER}`,
          `POSTGRES_PASSWORD=${spec.databasePassword}`,
          `POSTGRES_DB=${SILO_DATABASE_NAME}`,
        ],
        Labels: { [SILO_LABEL]: spec.projectName },
        Healthcheck: {
          Test: ['CMD-SHELL', `pg_isready -U ${SILO_DATABASE_USER} -d ${SILO_DATABASE_NAME}`],
          Interval: 2_000_000_000,
          Timeout: 2_000_000_000,
          Retries: 30,
        },
        HostConfig: {
          NetworkMode: spec.projectName,
          RestartPolicy: { Name: 'unless-stopped' },
          Mounts: [{ Type: 'volume', Source: `${name}-data`, Target: '/var/lib/postgresql' }],
          Memory: spec.resources.database.memory_mb * 1024 * 1024,
          NanoCpus: Math.round(spec.resources.database.cpu * 1e9),
        },
        NetworkingConfig: { EndpointsConfig: { [spec.projectName]: { Aliases: ['db'] } } },
      });
    }
    if (!existing?.State.Running) await this.#start(name);
    await this.#waitHealthy(name, 90_000);
  }

  databaseUrl(spec: SiloSpec): string {
    const password = encodeURIComponent(spec.databasePassword);
    return `postgres://${SILO_DATABASE_USER}:${password}@db:5432/${SILO_DATABASE_NAME}`;
  }

  /** O engine não guarda estado no container: recriar é o jeito idempotente de aplicar imagem e env novos. */
  async ensureEngine(spec: SiloSpec): Promise<void> {
    const env = { ...spec.engineEnv, DATABASE_URL: this.databaseUrl(spec) };
    await this.#createEngine(spec.projectName, spec.engineImage, env, spec);
  }

  /** Em dev o roteamento vem das labels do Traefik, aplicadas ao criar o engine. */
  ensureDomain(spec: SiloSpec): Promise<{ publicUrl: string }> {
    return Promise.resolve({ publicUrl: `${this.#scheme}://${spec.publicHost}` });
  }

  /** Em dev os rótulos do Traefik são fixos na criação do container: só registra (sem efeito). */
  setCustomDomain(_projectName: string, _host: string | null): Promise<void> {
    return Promise.resolve();
  }

  async internalUrl(spec: SiloSpec): Promise<string> {
    const info = await this.#inspect(`${spec.projectName}-engine`);
    const port = info?.NetworkSettings.Ports[INTERNAL_PORT_KEY]?.[0]?.HostPort;
    if (!port) throw new OrchestratorError(`porta interna do engine ${spec.projectName} não publicada`);
    return `http://127.0.0.1:${port}`;
  }

  async startEngine(projectName: string): Promise<void> {
    await this.#start(`${projectName}-engine`);
  }

  async stopEngine(projectName: string): Promise<void> {
    try {
      await this.#docker.getContainer(`${projectName}-engine`).stop({ t: 10 });
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 304) throw error;
    }
  }

  async restartEngine(projectName: string): Promise<void> {
    await this.#docker.getContainer(`${projectName}-engine`).restart({ t: 10 });
  }

  runBackup(): Promise<void> {
    return Promise.reject(new OrchestratorError('Backup sob demanda só existe nos servidores Easypanel.'));
  }

  async updateEngineImage(projectName: string, image: string): Promise<void> {
    const info = await this.#inspect(`${projectName}-engine`);
    if (!info) throw new OrchestratorError(`engine ${projectName} não existe`);
    const env = Object.fromEntries(
      info.Config.Env.map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }),
    );
    await this.#createEngine(projectName, image, env, null, info);
  }

  async destroy(projectName: string): Promise<void> {
    const containers = await this.#docker.listContainers({
      all: true,
      filters: { label: [`${SILO_LABEL}=${projectName}`] },
    });
    for (const container of containers) {
      await this.#docker.getContainer(container.Id).remove({ force: true, v: true });
    }
    for (const volume of [`${projectName}-db-data`]) {
      try {
        await this.#docker.getVolume(volume).remove();
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    try {
      await this.#docker.getNetwork(projectName).remove();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async capacity(): Promise<ServerCapacity> {
    const info = (await this.#docker.info()) as { MemTotal?: number };
    return {
      memoryUsedPct: null,
      diskUsedPct: null,
      cpuUsedPct: null,
      memoryTotalMb: info.MemTotal ? Math.round(info.MemTotal / 1024 / 1024) : null,
      measuredAt: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------------------------------------

  async #createEngine(
    projectName: string,
    image: string,
    env: Record<string, string>,
    spec: SiloSpec | null,
    previous?: Docker.ContainerInspectInfo,
  ): Promise<void> {
    const name = `${projectName}-engine`;
    await this.#ensureImage(image);
    const current = previous ?? (await this.#inspect(name));
    if (current) await this.#docker.getContainer(name).remove({ force: true });

    const host = spec?.publicHost ?? current?.Config.Labels[`${SILO_LABEL}.host`] ?? '';
    const router = projectName.replace(/[^a-z0-9-]/g, '-');
    const resources = spec?.resources.engine;
    await this.#docker.createContainer({
      name,
      Image: image,
      Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
      ExposedPorts: { [`${String(ENGINE_PUBLIC_PORT)}/tcp`]: {}, [INTERNAL_PORT_KEY]: {} },
      Labels: {
        [SILO_LABEL]: projectName,
        [`${SILO_LABEL}.host`]: host,
        'traefik.enable': 'true',
        [`traefik.http.routers.${router}.rule`]: `Host(\`${host}\`)`,
        [`traefik.http.routers.${router}.entrypoints`]: 'web',
        [`traefik.http.services.${router}.loadbalancer.server.port`]: String(ENGINE_PUBLIC_PORT),
      },
      HostConfig: {
        NetworkMode: projectName,
        RestartPolicy: { Name: 'unless-stopped' },
        PortBindings: { [INTERNAL_PORT_KEY]: [{ HostIp: '127.0.0.1', HostPort: '' }] },
        ExtraHosts: ['host.docker.internal:host-gateway'],
        ...(resources
          ? { Memory: resources.memory_mb * 1024 * 1024, NanoCpus: Math.round(resources.cpu * 1e9) }
          : current
            ? { Memory: current.HostConfig.Memory, NanoCpus: current.HostConfig.NanoCpus }
            : {}),
      },
    });
    try {
      await this.#docker.getNetwork(this.#routerNetwork).connect({ Container: name });
    } catch (error) {
      if (!isConflict(error)) {
        throw new OrchestratorError(
          `não foi possível ligar o engine à rede ${this.#routerNetwork} (o compose de dev está no ar?): ${(error as Error).message}`,
        );
      }
    }
    await this.#start(name);
  }

  async #inspect(name: string): Promise<Docker.ContainerInspectInfo | null> {
    try {
      return await this.#docker.getContainer(name).inspect();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async #start(name: string): Promise<void> {
    try {
      await this.#docker.getContainer(name).start();
    } catch (error) {
      // 304: já está rodando.
      if ((error as { statusCode?: number }).statusCode !== 304) throw error;
    }
  }

  async #ensureImage(image: string): Promise<void> {
    try {
      await this.#docker.getImage(image).inspect();
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const stream = await this.#docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      this.#docker.modem.followProgress(stream, (error: Error | null) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  async #waitHealthy(name: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const info = await this.#inspect(name);
      const status = info?.State.Health?.Status;
      if (status === 'healthy') return;
      if (Date.now() > deadline)
        throw new OrchestratorError(`${name} não ficou saudável a tempo (status: ${String(status)})`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}
