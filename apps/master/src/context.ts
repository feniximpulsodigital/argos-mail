/**
 * Montagem dos services do master a partir das dependências de infraestrutura. Rotas, jobs e CLI
 * usam os mesmos services (CLAUDE.md §5).
 */
import type { Clock } from '@argos/shared/dates';
import type { SecretBox } from '@argos/server-kit';
import type pg from 'pg';
import { AuthService } from './auth/service.ts';
import { systemActor } from './auth/permissions.ts';
import type { Database } from './db/client.ts';
import type { Mailer } from './mail/mailer.ts';
import { AlertsService } from './monitoring/alerts.ts';
import { Monitor } from './monitoring/monitor.ts';
import { PlansService } from './plans/service.ts';
import type { AwsProvisioner } from './provisioning/aws.ts';
import { ProvisioningService, type ProvisioningConfig } from './provisioning/service.ts';
import { ServersService, type OrchestratorFactory } from './servers/service.ts';
import { TenantsService } from './tenants/service.ts';
import { UsersService } from './users/service.ts';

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
  monitor: Monitor;
}

export function createServices(deps: ServiceDeps): Services {
  const { db, clock, secretBox } = deps;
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
    mailer: deps.mailer,
    config: deps.provisioning,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  return {
    auth: new AuthService(deps),
    users: new UsersService(db, clock),
    plans: new PlansService(db, clock),
    tenants,
    servers,
    alerts,
    provisioning,
    monitor: new Monitor({ db, clock, alerts, provisioning, servers }),
  };
}
