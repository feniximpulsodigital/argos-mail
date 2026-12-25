/**
 * Manutenção diária do silo (job agendado): fotografia do uso, envio do uso ao master (dias ainda não
 * enviados), avisos de limite suave, retenção do audit log e limpeza de tokens e sessões vencidos.
 */
import { addDays, toCalendarDate } from '@argos/shared/dates';
import { and, isNotNull, lt, or } from 'drizzle-orm';
import type { Services } from '../context.ts';
import type { RetentionResult } from '../retention/service.ts';
import type { MasterClient } from '../silo/master-client.ts';
import { loginCodes, sessions, userTokens } from '../db/schema.ts';

export interface DailyResult {
  reportedDays: number;
  auditRemoved: number;
  limitNotices: number;
  retention: RetentionResult;
  webhookDeliveriesRemoved: number;
  abandonedUploads: number;
}

export async function runDailyMaintenance(services: Services, master: MasterClient | null): Promise<DailyResult> {
  const now = services.clock.now();
  const today = toCalendarDate(now);
  await services.usage.snapshot(today);

  let reportedDays = 0;
  if (master) {
    // Reenvia a última semana (idempotente por dia no master); hoje vai parcial e é substituído amanhã.
    const days = await services.usage.range(addDays(today, -7), today);
    for (const usage of days) {
      await master.reportUsage(usage);
      await services.usage.markReported(usage.date);
      reportedDays++;
    }
  }

  const limitNotices = await services.usage.checkSoftLimits();
  const auditRemoved = await services.audit.applyRetention(now);
  const retention = await services.retention.apply();
  // Histórico de entregas de webhook concluídas: 30 dias.
  const webhookDeliveriesRemoved = await services.webhooks.purge(new Date(now.getTime() - 30 * 86_400_000));
  const abandonedUploads = await services.files.purgeAbandoned();

  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  await services.db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, weekAgo), and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, weekAgo))));
  await services.db.delete(loginCodes).where(lt(loginCodes.expiresAt, weekAgo));
  await services.db.delete(userTokens).where(and(lt(userTokens.expiresAt, weekAgo), isNotNull(userTokens.usedAt)));

  return { reportedDays, auditRemoved, limitNotices, retention, webhookDeliveriesRemoved, abandonedUploads };
}
