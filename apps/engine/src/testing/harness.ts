/**
 * Ambiente de integração do engine: PostgreSQL 18 real (Testcontainers), services reais, emails em
 * memória e fila que executa na hora. Ajudantes para assinar chamadas internas e entrar no console.
 */
import type { ConsoleDomainRegistry } from '../silo/branding.ts';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { MemorySendingAdapter, snsStringToSign, SnsVerifier, type SnsMessage } from '@argos/email';
import {
  base32Decode,
  checkDatabase,
  createPool,
  generateEncryptionKey,
  PgNonceStore,
  timeStep,
  totpAt,
} from '@argos/server-kit';
import { fixedClock, type ControlledClock } from '@argos/shared/dates';
import { signRequest, type BootstrapBody } from '@argos/shared/internal-api';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import type { ProviderFactory } from '../ai/providers/index.ts';
import { createServices, internalAccountOf, type Services } from '../context.ts';
import { createDatabase, migrateEngine, type Database } from '../db/client.ts';
import { buildInternalApp } from '../internal/internal-app.ts';
import { InlineQueue, QUEUES } from '../jobs/queue.ts';
import { MemorySystemMailer } from '../mail/system-mail.ts';
import { buildPublicApp } from '../public-app.ts';
import type { DnsResolver } from '../sending/dns.ts';
import { LocalDomainRegistry } from '../sending/domains.ts';
import { MemoryObjectStore, type ObjectStore } from '../files/store.ts';

export const SNS_TOPIC = 'arn:aws:sns:sa-east-1:123456789012:argos-cliente';
const SNS_CERT_URL = 'https://sns.sa-east-1.amazonaws.com/SimpleNotificationService-teste.pem';

/** DNS falso e editável: nome → registros. */
export class FakeResolver implements DnsResolver {
  ns = new Map<string, string[]>();
  mx = new Map<string, { exchange: string; priority: number }[]>();
  txt = new Map<string, string[][]>();
  cname = new Map<string, string[]>();
  #get<T>(map: Map<string, T[]>, name: string): Promise<T[]> {
    const value = map.get(name);
    return value
      ? Promise.resolve(value)
      : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  }
  resolveNs = (name: string) => this.#get(this.ns, name);
  resolveMx = (name: string) => this.#get(this.mx, name);
  resolveTxt = (name: string) => this.#get(this.txt, name);
  resolveCname = (name: string) => this.#get(this.cname, name);
}

export const INTERNAL_SECRET = 'segredo-interno-de-teste-com-32-caracteres';
export const TENANT_ID = '0190a000-0000-7000-8000-0000000000aa';
export const PUBLIC_URL = 'https://cliente.argos.test';
export const OWNER_EMAIL = 'dono@cliente.test';
export const OWNER_PASSWORD = 'senha-forte-do-cliente';

export function bootstrapBody(
  overrides: { email?: string; contacts?: number | null; overage?: boolean; members?: number } = {},
): BootstrapBody {
  return {
    tenant: { id: TENANT_ID, slug: 'cliente', display_name: 'Cliente Exemplo' },
    owner: { email: overrides.email ?? 'Dono@Cliente.test', name: 'Dona do Cliente' },
    settings: {
      plan: { id: '0190a000-0000-7000-8000-0000000000bb', name: 'Essencial' },
      limits: {
        contacts: overrides.contacts === undefined ? 3000 : overrides.contacts,
        emails_per_month: 30000,
        workspaces: 2,
        members: overrides.members ?? 5,
        active_automations: 3,
        sending_domains: 1,
        webhook_endpoints: 1,
        message_retention_days: 30,
        file_storage_mb: 1024,
      },
      features: {
        ab_testing: false,
        custom_console_domain: false,
        white_label: false,
        priority_support: false,
        powered_by_badge: true,
        ai_enabled: true,
      },
      overage_enabled: overrides.overage ?? true,
      sending_rate_per_second: 5,
    },
  };
}

/** Quem está logado no console: cookie, CSRF e o workspace aberto. */
export interface ConsoleClient {
  cookie: string;
  csrf: string;
  workspaceId: string;
  /** Requisição autenticada (CSRF e workspace preenchidos). */
  request(options: InjectOptions & { url: string }): Promise<LightMyRequestResponse>;
}

export interface EngineHarness {
  container: StartedPostgreSqlContainer;
  pool: pg.Pool;
  db: Database;
  clock: ControlledClock;
  services: Services;
  mailer: MemorySystemMailer;
  queue: InlineQueue;
  /** Bucket dos arquivos (em memória, salvo se o teste passou outro). */
  objectStore: ObjectStore;
  /** Envios dos clientes (o "provedor" em memória). */
  adapter: MemorySendingAdapter;
  registry: LocalDomainRegistry;
  resolver: FakeResolver;
  /** URLs de confirmação do SNS que o engine chamou. */
  snsFetched: string[];
  /** Mensagem SNS assinada com a chave de teste (o verificador do harness confia nela). */
  snsSign(
    message: Omit<SnsMessage, 'Signature' | 'SignatureVersion' | 'SigningCertURL' | 'TopicArn'> & { TopicArn?: string },
  ): SnsMessage;
  publicApp: FastifyInstance;
  internal: FastifyInstance;
  /** Chamada assinada à API interna (como o master faz). */
  signed(method: 'POST' | 'PUT' | 'GET', path: string, payload?: unknown): Promise<LightMyRequestResponse>;
  /** Bootstrap + ativação do owner; devolve o cliente logado no workspace padrão. */
  setupOwner(body?: BootstrapBody): Promise<ConsoleClient>;
  /** Entra com email e senha (sem 2FA). */
  login(email: string, password: string, workspaceId?: string): Promise<ConsoleClient>;
  /** Cliente a partir de um cookie já emitido. */
  client(cookie: string, workspaceId?: string): Promise<ConsoleClient>;
  /** Chamada com chave de API. */
  withKey(secret: string, options: InjectOptions & { url: string }): Promise<LightMyRequestResponse>;
  /** Código TOTP válido para o segredo base32, no passo seguinte ao último usado. */
  totp(secret: string): string;
  close(): Promise<void>;
}

export function tokenFromUrl(url: string): string {
  return new URLSearchParams(new URL(url).hash.slice(1)).get('token') ?? '';
}

export function cookieFrom(response: LightMyRequestResponse): string {
  const cookie = response.cookies.find((c) => c.name === 'argos_session');
  return cookie ? `argos_session=${cookie.value}` : '';
}

export async function startEngineHarness(
  options: {
    now?: string;
    aiProviders?: ProviderFactory;
    objectStore?: ObjectStore;
    cloudflareFetch?: typeof fetch;
    consoleDomainRegistry?: ConsoleDomainRegistry | null;
  } = {},
): Promise<EngineHarness> {
  const container = await new PostgreSqlContainer('postgres:18-alpine').start();
  const pool = createPool(container.getConnectionUri(), 10, 'argos-engine-test');
  await migrateEngine(pool);
  const db = createDatabase(pool);
  const clock = fixedClock(options.now ?? '2026-12-20T12:00:00Z');
  const mailer = new MemorySystemMailer();
  const queue = new InlineQueue();
  const objectStore = options.objectStore ?? new MemoryObjectStore();
  const adapter = new MemorySendingAdapter();
  const registry = new LocalDomainRegistry();
  const resolver = new FakeResolver();
  const snsKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const snsPem = snsKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const snsFetched: string[] = [];
  const services = createServices({
    db,
    clock,
    encryptionKey: generateEncryptionKey(),
    mailer,
    queue,
    publicUrl: PUBLIC_URL,
    sessionTtlHours: 24,
    captcha: () => ({ verify: (token: string) => Promise.resolve(token === 'captcha-ok') }),
    sending: { adapter, tenantId: TENANT_ID },
    domainRegistry: registry,
    dnsResolver: resolver,
    snsVerifier: new SnsVerifier({ topicArns: [SNS_TOPIC], fetchCertificate: () => Promise.resolve(snsPem) }),
    fetch: (input) => {
      snsFetched.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(new Response('<ConfirmSubscriptionResponse/>', { status: 200 }));
    },
    // Os webhooks das automações vão para um servidor local do teste.
    outbound: { allowPrivateNetworks: true },
    ...(options.aiProviders ? { aiProviders: options.aiProviders } : {}),
    files: { store: objectStore, keyPrefix: TENANT_ID, cdnBaseUrl: null },
    ...(options.cloudflareFetch ? { cloudflareFetch: options.cloudflareFetch } : {}),
    consoleDomainRegistry: options.consoleDomainRegistry ?? null,
  });
  queue.on(QUEUES.contactImport, (data) => services.imports.process((data as { import_id: string }).import_id));
  const dispatch = async (data: object) => {
    await services.dispatcher.dispatch((data as { message_id: string }).message_id);
  };
  queue.on(QUEUES.sendTransactional, dispatch);
  queue.on(QUEUES.sendMarketing, dispatch);
  // Campanhas: os testes conduzem os lotes (`sendChunk`); a decisão do A/B roda pelos jobs adiados.
  queue.on(QUEUES.broadcastAbDecide, (data) =>
    services.broadcasts.decideAb((data as { broadcast_id: string }).broadcast_id),
  );
  // Segmentos: o recálculo pedido na criação/edição roda na hora. Jornadas: os testes chamam `runDue`.
  queue.on(QUEUES.segmentRefresh, async (data) => {
    const segmentId = (data as { segment_id?: string }).segment_id;
    if (segmentId) await services.segments.compute(segmentId);
    else await services.segments.refreshDirty();
  });

  const internal = buildInternalApp({
    version: 'test',
    secrets: [INTERNAL_SECRET],
    nonceStore: new PgNonceStore(pool),
    checkDatabase: () => checkDatabase(pool),
    bootstrap: (body) => services.silo.bootstrap(body),
    silo: services.silo,
    account: internalAccountOf(services),
    queues: () => queue.health(),
    clock,
  });
  const publicApp = await buildPublicApp({
    version: 'test',
    services,
    cookieSecure: true,
    rateLimits: {
      credentials: 10_000,
      publicActions: 10_000,
      publicPages: 10_000,
      v1: 10_000,
      mcp: 10_000,
      oauth: 10_000,
    },
  });
  let lastStep = 0;

  const signed: EngineHarness['signed'] = (method, path, payload) => {
    const json = payload === undefined ? '' : JSON.stringify(payload);
    const headers = signRequest(INTERNAL_SECRET, { method, pathWithQuery: path, body: json }, { now: clock.now() });
    return internal.inject({
      method,
      url: path,
      headers: { ...headers, ...(json ? { 'content-type': 'application/json' } : {}) },
      ...(json ? { payload: json } : {}),
    });
  };

  const client = async (cookie: string, workspaceId?: string): Promise<ConsoleClient> => {
    const session = await publicApp.inject({ method: 'GET', url: '/console-api/session', headers: { cookie } });
    if (session.statusCode !== 200) throw new Error(`sessão inválida: ${session.body}`);
    const body = session.json<{ csrf_token: string; workspaces: { id: string }[] }>();
    const ws = workspaceId ?? body.workspaces[0]?.id ?? '';
    return {
      cookie,
      csrf: body.csrf_token,
      workspaceId: ws,
      request: (opts) =>
        publicApp.inject({
          ...opts,
          headers: { cookie, 'x-argos-csrf': body.csrf_token, 'x-argos-workspace': ws, ...opts.headers },
        }),
    };
  };

  const login = async (email: string, password: string, workspaceId?: string) => {
    const response = await publicApp.inject({
      method: 'POST',
      url: '/console-api/session',
      payload: { email, password },
    });
    if (response.statusCode !== 200) throw new Error(`login falhou: ${response.body}`);
    return client(cookieFrom(response), workspaceId);
  };

  return {
    container,
    pool,
    db,
    clock,
    services,
    mailer,
    queue,
    objectStore,
    adapter,
    registry,
    resolver,
    snsFetched,
    snsSign(message) {
      const draft: SnsMessage = {
        TopicArn: SNS_TOPIC,
        ...message,
        SignatureVersion: '2',
        SigningCertURL: SNS_CERT_URL,
        Signature: '',
      };
      const signer = createSign('RSA-SHA256');
      signer.update(snsStringToSign(draft));
      return { ...draft, Signature: signer.sign(snsKeys.privateKey, 'base64') };
    },
    publicApp,
    internal,
    signed,
    client,
    login,
    async setupOwner(body = bootstrapBody()) {
      const boot = await signed('POST', '/internal/bootstrap', body);
      const { activation_url: url } = boot.json<{ activation_url: string }>();
      const activation = await publicApp.inject({
        method: 'POST',
        url: '/console-api/activation',
        payload: { token: tokenFromUrl(url), password: OWNER_PASSWORD },
      });
      if (activation.statusCode !== 200) throw new Error(`ativação falhou: ${activation.body}`);
      return client(cookieFrom(activation));
    },
    withKey: (secret, opts) =>
      publicApp.inject({ ...opts, headers: { authorization: `Bearer ${secret}`, ...opts.headers } }),
    totp(secret) {
      // O mesmo passo não vale duas vezes (anti-replay): avança o relógio se preciso.
      if (timeStep(clock.now()) <= lastStep) clock.advanceMs(30_000);
      lastStep = timeStep(clock.now());
      return totpAt(base32Decode(secret), lastStep);
    },
    async close() {
      await Promise.all([internal.close(), publicApp.close()]);
      await pool.end();
      await container.stop();
    },
  };
}
