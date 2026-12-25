/**
 * Monta os services do engine a partir das dependências de infraestrutura. Rotas HTTP, MCP e o
 * assistente de IA (fases seguintes) recebem estes mesmos objetos: a regra de negócio, a checagem de
 * permissão e o audit log ficam só nos services.
 */
import type { SendingAdapter, SnsVerifier } from '@argos/email';
import type { CaptchaVerifier } from '@argos/server-kit';
import { TurnstileVerifier } from '@argos/server-kit';
import type { Clock } from '@argos/shared/dates';
import type { AnnouncementsBody } from '@argos/shared/internal-api';
import { AuditService } from './access/audit.ts';
import { AnnouncementsService } from './announcements/service.ts';
import { ApiKeysService } from './api-keys/service.ts';
import { AuthService } from './auth/service.ts';
import { FieldsService } from './contacts/fields.ts';
import { ImportsService } from './contacts/imports.ts';
import { ContactsService } from './contacts/service.ts';
import { Suppressions } from './contacts/suppression.ts';
import type { Database } from './db/client.ts';
import { QUEUES, type JobQueue } from './jobs/queue.ts';
import { BroadcastsService } from './broadcasts/service.ts';
import { AiService } from './ai/service.ts';
import { defaultProviderFactory, type ProviderFactory } from './ai/providers/index.ts';
import { AutomationsService } from './automations/service.ts';
import { Signals } from './automations/signals.ts';
import { EventsService } from './events/service.ts';
import type { OutboundPolicy } from './security/outbound.ts';
import { SegmentsService } from './segments/service.ts';
import { PublicSubscriptionService } from './lists/public.ts';
import { ListsService } from './lists/service.ts';
import type { SystemMailer } from './mail/system-mail.ts';
import { SiloKeys } from './security/keys.ts';
import { SiloService } from './silo/bootstrap.ts';
import type { MasterClient } from './silo/master-client.ts';
import { MessagesService } from './messages/service.ts';
import type { DnsResolver } from './sending/dns.ts';
import { systemResolver } from './sending/dns.ts';
import { Dispatcher } from './sending/dispatcher.ts';
import { DomainsService, type DomainRegistry } from './sending/domains.ts';
import { SesEventsService } from './sending/events.ts';
import { SendingHealthService } from './sending/health.ts';
import { SendersService } from './sending/senders.ts';
import { CircuitBreaker, PriorityRateLimiter, type LimiterClock } from './sending/throttle.ts';
import { TrackingService } from './sending/tracking.ts';
import { TemplatesService } from './templates/service.ts';
import { TransactionalService } from './transactional/service.ts';
import { UsageService } from './usage/service.ts';
import { RetentionService } from './retention/service.ts';
import { FilesService } from './files/service.ts';
import { BrandingService, type ConsoleDomainRegistry } from './silo/branding.ts';
import type { ObjectStore } from './files/store.ts';
import { WebhooksService } from './webhooks/service.ts';
import { WorkspacesService } from './workspaces/service.ts';

export interface ServiceDeps {
  db: Database;
  clock: Clock;
  encryptionKey: string;
  mailer: SystemMailer;
  queue: JobQueue;
  publicUrl: string;
  sessionTtlHours: number;
  /** Ligação com o master (uso diário, resumo de cobrança); nula em dev sem master. */
  master?: MasterClient | null;
  /** Verificador do captcha a partir do segredo do workspace (padrão: Turnstile real). */
  captcha?: (secret: string) => CaptchaVerifier;
  /** Envio: adaptador (SES em produção, SMTP/Mailpit em dev; nulo = sem provedor) e o tenant. */
  sending?: { adapter: SendingAdapter | null; tenantId: string };
  /** Registro de domínios (o master; em dev sem master, um registro local). */
  domainRegistry?: DomainRegistry | null;
  dnsResolver?: DnsResolver;
  /** Validação dos eventos do SES pelo SNS; nulo = endpoint desligado. */
  snsVerifier?: SnsVerifier | null;
  /** Relógio do limitador de ritmo (testes). */
  limiterClock?: LimiterClock;
  /** `fetch` da confirmação da assinatura do SNS (testes). */
  fetch?: typeof fetch;
  /** Chamadas a URLs do cliente (webhook das automações): redes privadas só em dev/testes. */
  outbound?: OutboundPolicy;
  /** Provedores de IA do assistente (os testes usam um provedor roteirizado). */
  aiProviders?: ProviderFactory;
  /** URL base de provedor de IA em rede privada (Ollama local): liberação explícita do dono. */
  aiAllowPrivateBaseUrl?: boolean;
  /** `fetch` da API da Cloudflare (testes). */
  cloudflareFetch?: typeof fetch;
  /** Quem liga o domínio próprio do console (o master; nulo = liga direto, dev isolado). */
  consoleDomainRegistry?: ConsoleDomainRegistry | null;
  /** Arquivos: bucket (nulo = desligado), prefixo das chaves e CDN opcional. */
  files?: { store: ObjectStore | null; keyPrefix: string; cdnBaseUrl: string | null };
}

export function createServices(deps: ServiceDeps) {
  const { db, clock, mailer } = deps;
  const publicUrl = deps.publicUrl.replace(/\/+$/, '');
  const keys = new SiloKeys(deps.encryptionKey);
  const suppressions = new Suppressions(keys);
  const usage = new UsageService({ db, clock, mailer, publicUrl });
  const fields = new FieldsService(db);
  const signals = new Signals();
  const contacts = new ContactsService({ db, clock, usage, fields, suppressions, signals });
  const lists = new ListsService({ db, clock, suppressions, mailer, publicUrl, signals });
  const silo = new SiloService(db, clock, publicUrl);
  const workspaces = new WorkspacesService({ db, clock, keys, mailer, usage, publicUrl });
  const runtime = deps.sending ?? { adapter: null, tenantId: 'dev' };
  const senders = new SendersService(db, clock);
  const templates = new TemplatesService(db, clock);
  const messages = new MessagesService({ db, clock, keys, queue: deps.queue });
  const limiter = new PriorityRateLimiter(1, deps.limiterClock);
  const breaker = new CircuitBreaker();
  const dispatcher = new Dispatcher({
    db,
    clock,
    keys,
    suppressions,
    usage,
    queue: deps.queue,
    runtime,
    limiter,
    breaker,
  });
  const domains = new DomainsService({
    db,
    clock,
    registry: deps.domainRegistry === undefined ? (deps.master ?? null) : deps.domainRegistry,
    resolver: deps.dnsResolver ?? systemResolver,
    mailer,
    usage,
    publicUrl,
    ...(deps.cloudflareFetch ? { cloudflareFetch: deps.cloudflareFetch } : {}),
  });
  const publicLists = new PublicSubscriptionService({
    db,
    clock,
    keys,
    suppressions,
    lists,
    contacts,
    usage,
    publicUrl,
    captcha: deps.captcha ?? ((secret) => new TurnstileVerifier(secret)),
  });
  const segments = new SegmentsService({ db, clock, fields, queue: deps.queue, signals });
  const broadcasts = new BroadcastsService({
    db,
    clock,
    keys,
    suppressions,
    usage,
    templates,
    senders,
    publicLists,
    queue: deps.queue,
    runtime,
    limiter,
    breaker,
    refreshRate: () => dispatcher.refreshRate(),
    publicUrl,
    segments,
  });
  const automations = new AutomationsService({
    db,
    clock,
    keys,
    suppressions,
    usage,
    lists,
    segments,
    templates,
    senders,
    messages,
    publicLists,
    runtime,
    publicUrl,
    outbound: deps.outbound ?? { allowPrivateNetworks: false },
  });
  signals.attach(automations);
  const outbound = deps.outbound ?? { allowPrivateNetworks: false };
  const ai = new AiService({
    db,
    clock,
    keys,
    usage,
    workspaces,
    publicUrl,
    outbound,
    allowPrivateBaseUrl: deps.aiAllowPrivateBaseUrl ?? false,
    providers:
      deps.aiProviders ?? defaultProviderFactory({ allowPrivateNetworks: deps.aiAllowPrivateBaseUrl ?? false }),
  });
  const services = {
    db,
    clock,
    keys,
    queue: deps.queue,
    master: deps.master ?? null,
    publicUrl,
    silo,
    usage,
    suppressions,
    fields,
    contacts,
    lists,
    workspaces,
    runtime,
    domains,
    senders,
    templates,
    messages,
    limiter,
    dispatcher,
    transactional: new TransactionalService({
      db,
      clock,
      contacts,
      suppressions,
      senders,
      templates,
      messages,
      usage,
      runtime,
      publicUrl,
    }),
    sesEvents: new SesEventsService({
      db,
      clock,
      suppressions,
      usage,
      verifier: deps.snsVerifier ?? null,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
    tracking: new TrackingService(db, clock, keys, signals),
    sendingHealth: new SendingHealthService(db, clock, messages),
    auth: new AuthService({ db, clock, keys, mailer, sessionTtlHours: deps.sessionTtlHours }),
    apiKeys: new ApiKeysService(db, clock),
    audit: new AuditService(db),
    announcements: new AnnouncementsService(db, clock),
    imports: new ImportsService({
      db,
      clock,
      usage,
      fields,
      suppressions,
      signals,
      enqueue: (importId) => deps.queue.send(QUEUES.contactImport, { import_id: importId }),
    }),
    publicLists,
    broadcasts,
    signals,
    segments,
    events: new EventsService({ db, clock, usage, signals }),
    automations,
    ai,
    webhooks: new WebhooksService({ db, clock, keys, usage, outbound }),
    retention: new RetentionService({ db, clock, usage, suppressions, broadcasts }),
    branding: new BrandingService({
      db,
      clock,
      resolver: deps.dnsResolver ?? systemResolver,
      registry: deps.consoleDomainRegistry === undefined ? (deps.master ?? null) : deps.consoleDomainRegistry,
      publicUrl,
    }),
    files: new FilesService({
      db,
      clock,
      usage,
      publicUrl,
      store: deps.files?.store ?? null,
      keyPrefix: deps.files?.keyPrefix ?? 'dev',
      cdnBaseUrl: deps.files?.cdnBaseUrl ?? null,
    }),
  };
  ai.attach(services);
  return services;
}

export type Services = ReturnType<typeof createServices>;

/** O que a API interna do engine expõe ao master além do estado da conta (uso, suporte, comunicados). */
export function internalAccountOf(services: Services) {
  return {
    usage: async (from: string, to: string) => {
      await services.usage.snapshot();
      return services.usage.range(from, to);
    },
    supportSession: async (input: {
      operator: { id: string; name: string; email: string };
      reason: string;
      ttlSeconds: number;
    }) => {
      const { token, expiresAt } = await services.auth.createSupportToken(input);
      // O token vai no fragmento (#): não aparece em logs de acesso nem no Referer.
      return { loginUrl: `${services.publicUrl}/suporte#token=${token}`, expiresAt };
    },
    replaceAnnouncements: (body: AnnouncementsBody) => services.announcements.replace(body),
  };
}
