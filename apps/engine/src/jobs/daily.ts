/**
 * Manutenção diária do silo (job agendado): fotografia do uso, envio do uso ao master (dias ainda não
 * enviados), avisos de limite suave, retenção do audit log e limpeza de tokens e sessões vencidos.
 */
import { addDays, toCalendarDate } from '@argos/shared/dates';
import { callInternal, masterInternalRoutes, okResponseSchema } from '@argos/shared/internal-api';
import { and, isNotNull, lt, or } from 'drizzle-orm';
import type { Services } from '../context.ts';
import { loginCodes, sessions, userTokens } from '../db/schema.ts';

export interface MasterLink {
  masterUrl: string;
  secret: string;
  tenantId: string;
}

export interface DailyResult {
  reportedDays: number;
  auditRemoved: number;
  limitNotices: number;
}

export async function runDailyMaintenance(services: Services, master: MasterLink | null): Promise<DailyResult> {
  const now = services.clock.now();
  const today = toCalendarDate(now);
  await services.usage.snapshot(today);

  let reportedDays = 0;
  if (master) {
    // Reenvia a última semana (idempotente por dia no master); hoje vai parcial e é substituído amanhã.
    const days = await services.usage.range(addDays(today, -7), today);
    for (const usage of days) {
      await callInternal({
        baseUrl: master.masterUrl,
        secret: master.secret,
        method: masterInternalRoutes.usageReport.method,
        path: masterInternalRoutes.usageReport.path,
        body: { tenant_id: master.tenantId, usage },
        response: okResponseSchema,
        timeoutMs: 15_000,
      });
      await services.usage.markReported(usage.date);
      reportedDays++;
    }
  }

  const limitNotices = await services.usage.checkSoftLimits();
  const auditRemoved = await services.audit.applyRetention(now);

  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  await services.db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, weekAgo), and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, weekAgo))));
  await services.db.delete(loginCodes).where(lt(loginCodes.expiresAt, weekAgo));
  await services.db.delete(userTokens).where(and(lt(userTokens.expiresAt, weekAgo), isNotNull(userTokens.usedAt)));

  return { reportedDays, auditRemoved, limitNotices };
}
