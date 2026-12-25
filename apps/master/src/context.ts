/**
 * Montagem dos services do master a partir das dependências de infraestrutura. Rotas, jobs e CLI
 * usam os mesmos services (CLAUDE.md §5).
 */
import type { Clock } from '@argos/shared/dates';
import type { SecretBox } from '@argos/server-kit';
import { and, eq, inArray } from 'drizzle-orm';
import type pg from 'pg';
import { AuthService } from './auth/service.ts';
import { systemActor } from './auth/permissions.ts';
import { AnnouncementsService } from './announcements/service.ts';
import { CheckoutService, TurnstileVerifier } from './billing/checkout.ts';
import { SupportService } from './support/service.ts';
import { Dunning } from './billing/dunning.ts';
import { BillingEvents } from './billing/events.ts';
import { FinanceService } from './billing/finance.ts';
import { BillingLifecycle } from './billing/lifecycle.ts';
import { PriceMigrationService } from './billing/price-migration.ts';
import { PlanChangeService } from './billing/plan-change.ts';
import { BillingService } from './billing/service.ts';
import { AiControlService } from './ai/service.ts';
import { SettingsService } from './billing/settings.ts';
import type { Database } from './db/client.ts';
import { tenants as tenantsTable } from './db/schema.ts';
import type { Mailer } from './mail/mailer.ts';
import { AlertsService } from './monitoring/alerts.ts';
import { Monitor } from './monitoring/monitor.ts';
import { PlansService } from './plans/service.ts';
import type { AwsProvisioner } from './provisioning/aws.ts';
import { SendingService } from './sending/service.ts';
import type { PlatformDns } from './dns/platform-dns.ts';
import { EngineVersionsService } from './engine-versions/service.ts';
import { ProvisioningService, type ProvisioningConfig } from './provisioning/service.ts';
import { ServersService, type OrchestratorFactory } from './servers/service.ts';
import { SiloControl } from './silos/control.ts';
import { TenantsService } from './tenants/service.ts';
import { UsersService } from './users/service.ts';

export interface BillingConfig {
  /** `production` no Asaas só com NODE_ENV=production. */
  allowProductionAsaas: boolean;
  masterPublicUrl: string;
  siteUrl: string;
  asaasWebhookEmail: string;
  asaasUserAgent: string;
  /** Asaas fake (dev/E2E). */
  asaasBaseUrl?: string | undefined;
  turnstileSecret: string;
  /** `fetch` das chamadas ao Asaas e ao Turnstile (testes). */
  fetch?: typeof fetch;
}

export interface ServiceDeps {
  db: Database;
  pool: pg.Pool;
  clock: Clock;
  secretBox: SecretBox;
  sessionTtlHours: number;
  orchestratorFor: OrchestratorFactory;
  aws: AwsProvisioner;
  mailer: Mailer;
  provisioning: ProvisioningConfig;
  /** DNS da plataforma (Cloudflare); ausente = o DNS dos silos é cuidado fora do master. */
  platformDns?: PlatformDns | null;
  billing: BillingConfig;
  /** `fetch` das chamadas aos engines (testes). */
  fetch?: typeof fetch;
}

export interface Services {
  auth: AuthService;
  users: UsersService;
  plans: PlansService;
  tenants: TenantsService;
  servers: ServersService;
  alerts: AlertsService;
  provisioning: ProvisioningService;
  engineVersions: EngineVersionsService;
  monitor: Monitor;
  silos: SiloControl;
  settings: SettingsService;
  billing: BillingService;
  lifecycle: BillingLifecycle;
  events: BillingEvents;
  planChange: PlanChangeService;
  dunning: Dunning;
  priceMigrations: PriceMigrationService;
  finance: FinanceService;
  checkout: CheckoutService;
  support: SupportService;
  announcements: AnnouncementsService;
  sending: SendingService;
  ai: AiControlService;
  mailer: Mailer;
}

export function createServices(deps: ServiceDeps): Services {
  const { db, clock, secretBox, mailer } = deps;
  const alerts = new AlertsService(db, clock);
  const servers = new ServersService(db, secretBox, deps.orchestratorFor);
  // O tenant que entra em `provisioning` abre uma execução; a execução, ao terminar, ativa o tenant.
  let provisioning: ProvisioningService | null = null;
  const tenants = new TenantsService({
    db,
    clock,
    requestProvisioning: async (tenantId) => {
      if (!provisioning) throw new Error('provisionamento não configurado');
      await provisioning.start(systemActor('provisionamento'), tenantId);
    },
  });
  provisioning = new ProvisioningService({
    db,
    pool: deps.pool,
    clock,
    secretBox,
    servers,
    tenants,
    alerts,
    aws: deps.aws,
    mailer,
    config: deps.provisioning,
    platformDns: deps.platformDns ?? null,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const provisioningService = provisioning;

  const engineVersions = new EngineVersionsService({
    db,
    pool: deps.pool,
    clock,
    servers,
    alerts,
    checkHealth: (silo) => provisioningService.checkHealth(silo),
    healthTimeoutMs: deps.provisioning.healthTimeoutMs,
    healthPollMs: deps.provisioning.healthPollMs,
  });

  const silos = new SiloControl({ db, clock, secretBox, servers, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const settings = new SettingsService(db, secretBox, clock, {
    allowProduction: deps.billing.allowProductionAsaas,
    masterPublicUrl: deps.billing.masterPublicUrl,
    webhookEmail: deps.billing.asaasWebhookEmail,
    userAgent: deps.billing.asaasUserAgent,
    asaasBaseUrl: deps.billing.asaasBaseUrl,
    ...(deps.billing.fetch ? { fetch: deps.billing.fetch } : {}),
  });
  const billing = new BillingService({ db, clock, settings, alerts, mailer });
  const lifecycle = new BillingLifecycle({ db, clock, billing, settings, silos, alerts, mailer });
  tenants.setHooks(lifecycle);
  const events = new BillingEvents({ db, clock, settings, billing, lifecycle, tenants, alerts, mailer });
  const planChange = new PlanChangeService({ db, clock, billing, settings, silos, mailer });
  const priceMigrations = new PriceMigrationService({ db, clock, billing, alerts, mailer });
  const dunning = new Dunning({
    db,
    clock,
    billing,
    lifecycle,
    events,
    settings,
    tenants,
    alerts,
    mailer,
    priceMigrations,
  });
  const finance = new FinanceService({ db, clock, settings, alerts });
  const checkout = new CheckoutService({
    db,
    clock,
    tenants,
    billing,
    settings,
    turnstile: new TurnstileVerifier(deps.billing.turnstileSecret, deps.billing.fetch),
    siteUrl: deps.billing.siteUrl,
  });
  const plans = new PlansService(db, clock, {
    // Limites e recursos novos valem na hora para todos os clientes do plano (seção 3.6).
    onPlanUpdated: async (planId) => {
      for (const tenantId of await tenantsOnPlan(db, planId)) {
        await silos.pushLimits(tenantId).catch(async (error: unknown) => {
          await alerts.open({
            dedupeKey: `push_limits:${tenantId}`,
            kind: 'push_limits',
            severity: 'warning',
            message: `Não foi possível aplicar os limites novos no silo: ${error instanceof Error ? error.message : String(error)}`,
            tenantId,
          });
        });
      }
    },
  });

  return {
    auth: new AuthService(deps),
    users: new UsersService(db, clock),
    plans,
    tenants,
    servers,
    alerts,
    provisioning,
    engineVersions,
    monitor: new Monitor({ db, clock, alerts, provisioning, servers }),
    silos,
    settings,
    billing,
    lifecycle,
    events,
    planChange,
    dunning,
    priceMigrations,
    finance,
    checkout,
    support: new SupportService(db, silos),
    sending: new SendingService({ db, clock, aws: deps.aws }),
    ai: new AiControlService({
      db,
      clock,
      pushLimits: (tenantId) => silos.pushLimits(tenantId),
      onPushError: async (tenantId, error) => {
        await alerts.open({
          dedupeKey: `push_limits:${tenantId}`,
          kind: 'push_limits',
          severity: 'warning',
          message: `Não foi possível aplicar a política de IA no silo: ${error instanceof Error ? error.message : String(error)}`,
          tenantId,
        });
      },
      openAlert: (input) => alerts.open(input),
    }),
    mailer,
    announcements: new AnnouncementsService({
      db,
      clock,
      silos,
      onPushError: (tenantId, error) => {
        void alerts
          .open({
            dedupeKey: `push_announcements:${tenantId}`,
            kind: 'push_announcements',
            severity: 'info',
            message: `Comunicados não chegaram ao silo: ${error instanceof Error ? error.message : String(error)}`,
            tenantId,
          })
          .catch(() => undefined);
      },
    }),
  };
}

async function tenantsOnPlan(db: Database, planId: string): Promise<string[]> {
  const rows = await db
    .select({ id: tenantsTable.id })
    .from(tenantsTable)
    .where(and(eq(tenantsTable.planId, planId), inArray(tenantsTable.status, ['active', 'suspended'])));
  return rows.map((r) => r.id);
}
