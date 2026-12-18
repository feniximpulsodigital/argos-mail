import { and, count, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { alerts, tenants } from '../db/schema.ts';
import { requireActor } from '../http/session.ts';
import type { AlertRow, AlertsService } from './alerts.ts';

function serializeAlert(alert: AlertRow) {
  return {
    id: alert.id,
    kind: alert.kind,
    severity: alert.severity,
    message: alert.message,
    tenant_id: alert.tenantId,
    server_id: alert.serverId,
    opened_at: alert.openedAt.toISOString(),
    last_seen_at: alert.lastSeenAt.toISOString(),
    resolved_at: alert.resolvedAt?.toISOString() ?? null,
  };
}

export function registerMonitoringRoutes(app: FastifyInstance, service: AlertsService, db: Database): void {
  app.get('/api/alerts', async (request) => {
    requireActor(request);
    const { status } = z.object({ status: z.enum(['open', 'all']).default('open') }).parse(request.query);
    return { data: (await service.list({ open: status === 'open' })).map(serializeAlert) };
  });

  app.post('/api/alerts/:id/resolution', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    await service.resolveById(actor, id);
    return reply.status(204).send();
  });

  /** Números do painel inicial. */
  app.get('/api/dashboard', async (request) => {
    requireActor(request);
    const [byStatus, openAlerts, openCritical] = await Promise.all([
      db.select({ status: tenants.status, total: count() }).from(tenants).groupBy(tenants.status),
      db.$count(alerts, isNull(alerts.resolvedAt)),
      db.$count(alerts, and(isNull(alerts.resolvedAt), eq(alerts.severity, 'critical'))),
    ]);
    return {
      tenants_by_status: Object.fromEntries(byStatus.map((row) => [row.status, row.total])),
      open_alerts: openAlerts,
      open_critical_alerts: openCritical,
    };
  });
}
