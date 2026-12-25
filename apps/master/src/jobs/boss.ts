/**
 * Jobs do master no pg-boss (ADR-0007), no próprio banco do master (schema `pgboss`):
 * provisionamento, coleta de saúde a cada minuto, capacidade dos servidores a cada 5 minutos e os
 * jobs de cobrança (eventos do Asaas, régua diária e de hora em hora, reconciliação, excedente).
 * Horários de cobrança contam no fuso de São Paulo (ADR-0013).
 */
import { BILLING_TIME_ZONE } from '@argos/shared/dates';
import { PgBoss } from 'pg-boss';
import type { AnnouncementsService } from '../announcements/service.ts';
import type { Dunning } from '../billing/dunning.ts';
import type { BillingEvents, EventQueue } from '../billing/events.ts';
import type { FinanceService } from '../billing/finance.ts';
import type { Monitor } from '../monitoring/monitor.ts';
import type { EngineVersionsService, RolloutQueue } from '../engine-versions/service.ts';
import type { ProvisioningQueue, ProvisioningService } from '../provisioning/service.ts';

const QUEUES = {
  provision: 'provision',
  engineRollout: 'engine-rollout',
  monitorSilos: 'monitor-silos',
  monitorServers: 'monitor-servers',
  asaasEvent: 'asaas-event',
  billingHourly: 'billing-hourly',
  billingDaily: 'billing-daily',
  billingReconcile: 'billing-reconcile',
  billingOverage: 'billing-overage',
} as const;

export interface JobsOptions {
  connectionString: string;
  provisioning: ProvisioningService;
  engineVersions: EngineVersionsService;
  monitor: Monitor;
  events: BillingEvents;
  dunning: Dunning;
  finance: FinanceService;
  announcements: Pick<AnnouncementsService, 'pushAll'>;
  /** Liga os workers neste processo (sem eles, este processo só enfileira). */
  runWorkers: boolean;
  onError: (error: unknown) => void;
}

export interface Jobs {
  queue: ProvisioningQueue;
  rollouts: RolloutQueue;
  events: EventQueue;
  stop(): Promise<void>;
}

export async function startJobs(options: JobsOptions): Promise<Jobs> {
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: 'pgboss',
    application_name: 'argos-master-jobs',
  });
  boss.on('error', options.onError);
  await boss.start();

  // O provisionamento cuida das próprias falhas (passo com erro + alerta + reexecução manual).
  await boss.createQueue(QUEUES.provision, { retryLimit: 0, expireInSeconds: 3600 });
  // Um silo por vez e com rollback próprio; o job só não pode ficar órfão (a reexecução continua).
  await boss.createQueue(QUEUES.engineRollout, { retryLimit: 3, retryDelay: 60, expireInSeconds: 6 * 3600 });
  await boss.createQueue(QUEUES.monitorSilos, { retryLimit: 0, expireInSeconds: 300 });
  await boss.createQueue(QUEUES.monitorServers, { retryLimit: 0, expireInSeconds: 300 });
  // Evento do Asaas com erro é repetido com espera crescente; o job de hora em hora pega o que sobrar.
  await boss.createQueue(QUEUES.asaasEvent, {
    retryLimit: 8,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 300,
  });
  await boss.createQueue(QUEUES.billingHourly, { retryLimit: 0, expireInSeconds: 1800 });
  await boss.createQueue(QUEUES.billingDaily, { retryLimit: 2, retryDelay: 600, expireInSeconds: 3600 });
  await boss.createQueue(QUEUES.billingReconcile, { retryLimit: 2, retryDelay: 600, expireInSeconds: 3600 });
  await boss.createQueue(QUEUES.billingOverage, { retryLimit: 3, retryDelay: 3600, expireInSeconds: 3600 });

  if (options.runWorkers) {
    await boss.work<{ runId: string }>(QUEUES.provision, async ([job]) => {
      if (job) await options.provisioning.execute(job.data.runId);
    });
    await boss.work<{ rolloutId: string }>(QUEUES.engineRollout, async ([job]) => {
      if (job) await options.engineVersions.execute(job.data.rolloutId);
    });
    await boss.work(QUEUES.monitorSilos, async () => {
      await options.monitor.checkSilos();
    });
    await boss.work(QUEUES.monitorServers, async () => {
      await options.monitor.checkServers();
    });
    await boss.work<{ eventId: string }>(QUEUES.asaasEvent, async ([job]) => {
      if (job) await options.events.process(job.data.eventId);
    });
    await boss.work(QUEUES.billingHourly, async () => {
      await options.dunning.hourly();
    });
    await boss.work(QUEUES.billingDaily, async () => {
      await options.dunning.daily();
      await options.finance.checkMargins();
      // Silos que estavam fora do ar (ou novos) recebem os comunicados vigentes.
      await options.announcements.pushAll();
    });
    await boss.work(QUEUES.billingReconcile, async () => {
      await options.dunning.reconcile();
    });
    await boss.work(QUEUES.billingOverage, async () => {
      await options.dunning.closeOverage();
    });
    await boss.schedule(QUEUES.monitorSilos, '* * * * *');
    await boss.schedule(QUEUES.monitorServers, '*/5 * * * *');
    const sp = { tz: BILLING_TIME_ZONE };
    await boss.schedule(QUEUES.billingHourly, '7 * * * *', null, sp);
    await boss.schedule(QUEUES.billingDaily, '0 9 * * *', null, sp);
    await boss.schedule(QUEUES.billingReconcile, '30 4 * * *', null, sp);
    await boss.schedule(QUEUES.billingOverage, '0 6 1 * *', null, sp);
  }

  return {
    queue: {
      async enqueue(runId) {
        await boss.send(QUEUES.provision, { runId });
      },
    },
    rollouts: {
      async enqueue(rolloutId) {
        await boss.send(QUEUES.engineRollout, { rolloutId }, { singletonKey: rolloutId });
      },
    },
    events: {
      async enqueue(eventId) {
        await boss.send(QUEUES.asaasEvent, { eventId }, { singletonKey: eventId });
      },
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: 20_000 });
    },
  };
}
