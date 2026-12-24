/**
 * Filas do silo (pg-boss no PostgreSQL do próprio silo, ADR-0002). O processo `api` só enfileira; os
 * processos `all`/`worker` também consomem. Nomes das filas em um só lugar.
 */
import { PgBoss } from 'pg-boss';

export const QUEUES = {
  contactImport: 'contact-import',
  dailyMaintenance: 'daily-maintenance',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface QueueHealth {
  name: string;
  pending: number;
  active: number;
  failed: number;
}

export interface JobQueue {
  send(name: QueueName, data: object): Promise<void>;
  health(): Promise<QueueHealth[]>;
}

export class PgBossQueue implements JobQueue {
  readonly boss: PgBoss;

  constructor(connectionString: string, onError: (error: Error) => void) {
    this.boss = new PgBoss({ connectionString, max: 3, application_name: 'argos-engine-jobs' });
    this.boss.on('error', onError);
  }

  async start(): Promise<void> {
    await this.boss.start();
    for (const name of Object.values(QUEUES)) {
      await this.boss.createQueue(name, { retryLimit: 3, retryDelay: 30, expireInSeconds: 3600 });
    }
  }

  async send(name: QueueName, data: object): Promise<void> {
    await this.boss.send(name, data);
  }

  /** Um job por vez por fila neste processo (a importação já trabalha em lotes). */
  async work(name: QueueName, handler: (data: unknown) => Promise<void>): Promise<void> {
    await this.boss.work<unknown>(name, { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await handler(job.data);
    });
  }

  async schedule(name: QueueName, cron: string): Promise<void> {
    await this.boss.schedule(name, cron, {}, { tz: 'America/Sao_Paulo' });
  }

  async health(): Promise<QueueHealth[]> {
    const queues = await this.boss.getQueues(Object.values(QUEUES));
    return queues.map((q) => ({ name: q.name, pending: q.queuedCount, active: q.activeCount, failed: q.failedCount }));
  }

  async stop(): Promise<void> {
    await this.boss.stop({ graceful: true, timeout: 20_000 });
  }
}

/** Fila que executa na hora (testes e scripts). */
export class InlineQueue implements JobQueue {
  readonly #handlers = new Map<string, (data: object) => Promise<void>>();
  readonly sent: { name: QueueName; data: object }[] = [];

  on(name: QueueName, handler: (data: object) => Promise<void>): void {
    this.#handlers.set(name, handler);
  }

  async send(name: QueueName, data: object): Promise<void> {
    this.sent.push({ name, data });
    await this.#handlers.get(name)?.(data);
  }

  health(): Promise<QueueHealth[]> {
    return Promise.resolve(Object.values(QUEUES).map((name) => ({ name, pending: 0, active: 0, failed: 0 })));
  }
}
