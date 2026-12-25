/** Fakes de infraestrutura para testes do master (orquestrador e engine). */
import {
  bootstrapResponseSchema,
  engineInternalRoutes,
  INTERNAL_API_VERSION,
  verifyRequest,
  MemoryNonceStore,
  type HealthResponse,
} from '@argos/shared/internal-api';
import type { BillingConfig } from '../context.ts';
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
  readonly customDomains = new Map<string, string>();
  setCustomDomain = async (project: string, host: string | null) => {
    await this.#record(`customDomain:${project}:${host ?? '-'}`);
    if (host === null) this.customDomains.delete(project);
    else this.customDomains.set(project, host);
  };
  internalUrl = (spec: SiloSpec) => Promise.resolve(`http://engine.${spec.projectName}.test`);
  startEngine = (project: string) => this.#record(`start:${project}`);
  stopEngine = (project: string) => this.#record(`stop:${project}`);
  restartEngine = (project: string) => this.#record(`restart:${project}`);
  /** Imagem trocada por `updateEngineImage` (o engine falso passa a informar a tag como versão). */
  readonly images = new Map<string, string>();
  updateEngineImage = async (project: string, image: string) => {
    await this.#record(`update:${project}:${image}`);
    this.images.set(project, image);
  };
  runBackup = (project: string) => this.#record(`backup:${project}`);
  destroy = (project: string) => this.#record(`destroy:${project}`);
  capacity = () => Promise.resolve(this.capacityValue);
}

/**
 * Engine de mentira atrás de um `fetch`: confere a assinatura HMAC com o segredo que o orquestrador
 * recebeu no `INTERNAL_API_SECRETS` e responde health e bootstrap conforme o contrato.
 */
export class FakeEngines {
  readonly requests: string[] = [];
  /** Último corpo recebido por silo, por rota (`suspend`, `resume`, `limits`). */
  readonly received = new Map<string, Record<string, unknown>>();
  /** Estado de suspensão por projeto, como o engine o veria. */
  readonly suspended = new Map<string, boolean>();
  healthStatus: HealthResponse['status'] = 'ok';
  /** Imagens que sobem quebradas (health `down`), para testar o rollback automático. */
  readonly brokenImages = new Set<string>();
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
      const image = this.#orchestrator.images.get(project);
      return Response.json({
        status: image && this.brokenImages.has(image) ? 'down' : this.healthStatus,
        version: image ? (image.split(':').at(-1) ?? image) : '0.1.0-fake',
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
    const json = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    if (url.pathname === engineInternalRoutes.suspend.path) {
      this.suspended.set(project, true);
      this.received.set(`suspend:${project}`, json);
      return Response.json({ ok: true });
    }
    if (url.pathname === engineInternalRoutes.resume.path) {
      this.suspended.set(project, false);
      this.received.set(`resume:${project}`, json);
      return Response.json({ ok: true });
    }
    if (url.pathname === engineInternalRoutes.limits.path) {
      this.received.set(`limits:${project}`, json);
      return Response.json({ ok: true });
    }
    if (url.pathname === engineInternalRoutes.announcements.path) {
      this.received.set(`announcements:${project}`, json);
      return Response.json({ ok: true });
    }
    if (url.pathname === engineInternalRoutes.supportSession.path) {
      this.received.set(`support:${project}`, json);
      return Response.json({
        login_url: `${spec.engineEnv['PUBLIC_URL'] ?? ''}/suporte#token=token-falso-de-suporte`,
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      });
    }
    return new Response('não encontrado', { status: 404 });
  };
}

/** Turnstile de mentira: qualquer token passa, menos `captcha-invalido`. */
export const fakeTurnstileFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const body = init?.body;
  const form = body instanceof URLSearchParams ? body : new URLSearchParams(typeof body === 'string' ? body : '');
  return Promise.resolve(Response.json({ success: form.get('response') !== 'captcha-invalido', 'error-codes': [] }));
};

export function testBillingConfig(fetchImpl?: typeof fetch): BillingConfig {
  return {
    allowProductionAsaas: false,
    masterPublicUrl: 'https://master.test',
    siteUrl: 'https://site.test',
    asaasWebhookEmail: 'financeiro@argos.test',
    asaasUserAgent: 'ArgosMail-Test/1.0',
    asaasBaseUrl: 'https://asaas.test/v3',
    turnstileSecret: '1x0000000000000000000000000000000AA',
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

/** DNS da plataforma em memória: host → IPv4. */
export class FakePlatformDns {
  readonly records = new Map<string, string>();

  async pointA(host: string, ipv4: string): Promise<'created' | 'updated' | 'unchanged'> {
    await Promise.resolve();
    const current = this.records.get(host);
    this.records.set(host, ipv4);
    return current === undefined ? 'created' : current === ipv4 ? 'unchanged' : 'updated';
  }
}
