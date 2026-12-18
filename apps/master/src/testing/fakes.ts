/** Fakes de infraestrutura para testes do master (orquestrador e engine). */
import {
  bootstrapResponseSchema,
  engineInternalRoutes,
  INTERNAL_API_VERSION,
  verifyRequest,
  MemoryNonceStore,
  type HealthResponse,
} from '@argos/shared/internal-api';
import type { ServerCapacity } from '../db/schema.ts';
import type { Orchestrator, SiloSpec } from '../orchestrator/types.ts';

/** Orquestrador em memória. `failOnce` faz uma operação falhar uma única vez (simula queda no meio). */
export class FakeOrchestrator implements Orchestrator {
  readonly kind = 'docker_local';
  readonly calls: string[] = [];
  readonly specs = new Map<string, SiloSpec>();
  failOnce = new Set<string>();
  capacityValue: ServerCapacity = {
    memoryUsedPct: 30,
    diskUsedPct: 40,
    cpuUsedPct: 10,
    memoryTotalMb: 16_000,
    measuredAt: new Date(0).toISOString(),
  };

  #record(operation: string, spec?: SiloSpec): Promise<void> {
    this.calls.push(operation);
    if (spec) this.specs.set(spec.projectName, spec);
    if (this.failOnce.delete(operation)) return Promise.reject(new Error(`falha simulada em ${operation}`));
    return Promise.resolve();
  }

  ensureProject = (spec: SiloSpec) => this.#record('ensureProject', spec);
  ensureDatabase = (spec: SiloSpec) => this.#record('ensureDatabase', spec);
  databaseUrl = (spec: SiloSpec) => `postgres://argos:x@db:5432/${spec.projectName}`;
  ensureEngine = (spec: SiloSpec) => this.#record('ensureEngine', spec);
  ensureDomain = async (spec: SiloSpec) => {
    await this.#record('ensureDomain', spec);
    return { publicUrl: `http://${spec.publicHost}` };
  };
  internalUrl = (spec: SiloSpec) => Promise.resolve(`http://engine.${spec.projectName}.test`);
  startEngine = (project: string) => this.#record(`start:${project}`);
  stopEngine = (project: string) => this.#record(`stop:${project}`);
  restartEngine = (project: string) => this.#record(`restart:${project}`);
  updateEngineImage = (project: string) => this.#record(`update:${project}`);
  destroy = (project: string) => this.#record(`destroy:${project}`);
  capacity = () => Promise.resolve(this.capacityValue);
}

/**
 * Engine de mentira atrás de um `fetch`: confere a assinatura HMAC com o segredo que o orquestrador
 * recebeu no `INTERNAL_API_SECRETS` e responde health e bootstrap conforme o contrato.
 */
export class FakeEngines {
  readonly requests: string[] = [];
  healthStatus: HealthResponse['status'] = 'ok';
  unreachable = false;
  readonly #nonces = new MemoryNonceStore();
  readonly #orchestrator: FakeOrchestrator;

  constructor(orchestrator: FakeOrchestrator) {
    this.#orchestrator = orchestrator;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (this.unreachable) throw new TypeError('fetch failed');
    const project = url.hostname.replace(/^engine\./, '').replace(/\.test$/, '');
    const spec = this.#orchestrator.specs.get(project);
    if (!spec) return new Response('silo desconhecido', { status: 502 });
    const secret = spec.engineEnv['INTERNAL_API_SECRETS'] ?? '';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const verification = await verifyRequest(
      {
        method: init?.method ?? 'GET',
        pathWithQuery: `${url.pathname}${url.search}`,
        body,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      },
      { secrets: [secret], nonceStore: this.#nonces },
    );
    if (!verification.ok) return new Response(JSON.stringify({ title: verification.reason }), { status: 401 });
    this.requests.push(`${init?.method ?? 'GET'} ${url.pathname} ${project}`);

    if (url.pathname === engineInternalRoutes.health.path) {
      return Response.json({
        status: this.healthStatus,
        version: '0.1.0-fake',
        internal_api_version: INTERNAL_API_VERSION,
        uptime_seconds: 10,
        checked_at: new Date().toISOString(),
        database: { ok: true, latency_ms: 1, size_bytes: 1000 },
        queues: [],
        failed_jobs_24h: 0,
        suspended: false,
      } satisfies HealthResponse);
    }
    if (url.pathname === engineInternalRoutes.bootstrap.path) {
      return Response.json(
        bootstrapResponseSchema.parse({
          owner_user_id: '0190a000-0000-7000-8000-000000000001',
          activation_url: `${spec.engineEnv['PUBLIC_URL'] ?? ''}/activate#token=token-falso-de-ativacao`,
          already_bootstrapped: false,
        }),
      );
    }
    return new Response('não encontrado', { status: 404 });
  };
}
