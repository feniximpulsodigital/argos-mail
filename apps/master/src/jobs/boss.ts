/**
 * Jobs do master no pg-boss (ADR-0007), no próprio banco do master (schema `pgboss`):
 * provisionamento, coleta de saúde a cada minuto e capacidade dos servidores a cada 5 minutos.
 */
import { PgBoss } from 'pg-boss';
import type { Monitor } from '../monitoring/monitor.ts';
import type { ProvisioningQueue, ProvisioningService } from '../provisioning/service.ts';

const QUEUES = {
  provision: 'provision',
  monitorSilos: 'monitor-silos',
  monitorServers: 'monitor-servers',
} as const;

export interface JobsOptions {
  connectionString: string;
  provisioning: ProvisioningService;
  monitor: Monitor;
  /** Liga os workers neste processo (sem eles, este processo só enfileira). */
  runWorkers: boolean;
  onError: (error: unknown) => void;
}

export interface Jobs {
  queue: ProvisioningQueue;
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
  await boss.createQueue(QUEUES.monitorSilos, { retryLimit: 0, expireInSeconds: 300 });
  await boss.createQueue(QUEUES.monitorServers, { retryLimit: 0, expireInSeconds: 300 });

  if (options.runWorkers) {
    await boss.work<{ runId: string }>(QUEUES.provision, async ([job]) => {
      if (job) await options.provisioning.execute(job.data.runId);
    });
    await boss.work(QUEUES.monitorSilos, async () => {
      await options.monitor.checkSilos();
    });
    await boss.work(QUEUES.monitorServers, async () => {
      await options.monitor.checkServers();
    });
    await boss.schedule(QUEUES.monitorSilos, '* * * * *');
    await boss.schedule(QUEUES.monitorServers, '*/5 * * * *');
  }

  return {
    queue: {
      async enqueue(runId) {
        await boss.send(QUEUES.provision, { runId });
      },
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: 20_000 });
    },
  };
}
