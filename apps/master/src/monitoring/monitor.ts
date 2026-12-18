/**
 * Monitoramento (seção 3.4): coleta ativa de `/internal/health` a cada minuto, heartbeat passivo
 * com alerta depois de 3 minutos sem sinal, e capacidade dos servidores.
 */
import type { Clock } from '@argos/shared/dates';
import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { servers, silos, tenants } from '../db/schema.ts';
import type { ProvisioningService } from '../provisioning/service.ts';
import { overCapacity, type ServersService } from '../servers/service.ts';
import type { AlertsService } from './alerts.ts';

export const HEARTBEAT_GRACE_MS = 3 * 60_000;

export interface MonitorDeps {
  db: Database;
  clock: Clock;
  alerts: AlertsService;
  provisioning: ProvisioningService;
  servers: ServersService;
}

export interface MonitorReport {
  checked: number;
  healthy: number;
  missingHeartbeat: number;
}

export class Monitor {
  readonly #deps: MonitorDeps;

  constructor(deps: MonitorDeps) {
    this.#deps = deps;
  }

  /** Uma rodada: saúde de cada silo ativo e heartbeats atrasados. */
  async checkSilos(): Promise<MonitorReport> {
    const { db, clock, alerts, provisioning } = this.#deps;
    const rows = await db
      .select({ silo: silos, tenant: tenants })
      .from(silos)
      .innerJoin(tenants, eq(tenants.id, silos.tenantId))
      .where(inArray(tenants.status, ['active']));

    const report: MonitorReport = { checked: 0, healthy: 0, missingHeartbeat: 0 };
    for (const { silo, tenant } of rows) {
      report.checked++;
      const key = `silo_down:${tenant.id}`;
      try {
        const health = await provisioning.checkHealth(silo);
        const ok = health.status === 'ok';
        await db
          .update(silos)
          .set({ lastHealth: health, lastHealthOk: ok, lastHealthAt: clock.now(), engineVersion: health.version })
          .where(eq(silos.tenantId, tenant.id));
        if (ok) {
          report.healthy++;
          await alerts.resolveKey(key);
        } else {
          await alerts.open({
            dedupeKey: key,
            kind: 'silo_degraded',
            severity: health.status === 'down' ? 'critical' : 'warning',
            message: `Silo ${tenant.slug} respondeu "${health.status}" no health.`,
            tenantId: tenant.id,
          });
        }
      } catch (error) {
        await db
          .update(silos)
          .set({ lastHealthOk: false, lastHealthAt: clock.now() })
          .where(eq(silos.tenantId, tenant.id));
        await alerts.open({
          dedupeKey: key,
          kind: 'silo_down',
          severity: 'critical',
          message: `Silo ${tenant.slug} não respondeu ao health: ${(error as Error).message.slice(0, 200)}`,
          tenantId: tenant.id,
        });
      }

      const reference = silo.lastHeartbeatAt ?? silo.createdAt;
      const heartbeatKey = `heartbeat_missing:${tenant.id}`;
      if (clock.now().getTime() - reference.getTime() > HEARTBEAT_GRACE_MS) {
        report.missingHeartbeat++;
        await alerts.open({
          dedupeKey: heartbeatKey,
          kind: 'heartbeat_missing',
          severity: 'warning',
          message: `Silo ${tenant.slug} sem heartbeat há mais de 3 minutos.`,
          tenantId: tenant.id,
        });
      } else {
        await alerts.resolveKey(heartbeatKey);
      }
    }
    return report;
  }

  /** Mede a capacidade de cada servidor ativo e alerta quem passou do limite. */
  async checkServers(): Promise<void> {
    const { db, alerts } = this.#deps;
    const rows = await db
      .select()
      .from(servers)
      .where(and(inArray(servers.status, ['active', 'draining'])));
    for (const server of rows) {
      const key = `server_capacity:${server.id}`;
      try {
        const capacity = await this.#deps.servers.measure(server.id);
        const problem = overCapacity({ ...server, lastCapacity: capacity });
        if (problem) {
          await alerts.open({
            dedupeKey: key,
            kind: 'server_capacity',
            severity: 'warning',
            message: `Servidor ${server.name} acima do limite: ${problem}. Novos silos vão para outro servidor.`,
            serverId: server.id,
          });
        } else {
          await alerts.resolveKey(key);
        }
      } catch (error) {
        await alerts.open({
          dedupeKey: `server_unreachable:${server.id}`,
          kind: 'server_unreachable',
          severity: 'critical',
          message: `Não foi possível medir o servidor ${server.name}: ${(error as Error).message.slice(0, 200)}`,
          serverId: server.id,
        });
        continue;
      }
      await alerts.resolveKey(`server_unreachable:${server.id}`);
    }
  }
}
