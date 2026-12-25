/**
 * Filas do silo (pg-boss no PostgreSQL do próprio silo, ADR-0002). O processo `api` só enfileira; os
 * processos `all`/`worker` também consomem. Nomes das filas em um só lugar.
 */
import { PgBoss } from 'pg-boss';

export const QUEUES = {
  contactImport: 'contact-import',
  dailyMaintenance: 'daily-maintenance',
  /** Envio: filas separadas; o transacional nunca espera uma campanha grande (seção 5.6). */
  sendTransactional: 'send-transactional',
  sendMarketing: 'send-marketing',
  domainCheck: 'domain-check',
  /** Campanhas: um job por lote; o agendador acorda as campanhas agendadas. */
  broadcastSend: 'broadcast-send',
  broadcastAbDecide: 'broadcast-ab-decide',
  broadcastScheduler: 'broadcast-scheduler',
  /** Segmentos: recálculo de um segmento (ou dos marcados); automações: jornadas vencidas e gatilhos por data. */
  segmentRefresh: 'segment-refresh',
  journeyRun: 'journey-run',
  automationScheduler: 'automation-scheduler',
  /** Webhooks de saída: a cada minuto (e um laço curto no processo) entrega as vencidas. */
  webhookDeliver: 'webhook-deliver',
} as const;

/** Retentativa com backoff nas filas de envio; o "enviado" só conta o que o provedor aceitou. */
const QUEUE_OPTIONS: Partial<
  Record<QueueName, { retryLimit: number; retryDelay: number; retryBackoff?: boolean; expireInSeconds: number }>
> = {
  'send-transactional': { retryLimit: 6, retryDelay: 5, retryBackoff: true, expireInSeconds: 300 },
  'send-marketing': { retryLimit: 6, retryDelay: 30, retryBackoff: true, expireInSeconds: 900 },
  'domain-check': { retryLimit: 0, retryDelay: 0, expireInSeconds: 600 },
  'broadcast-send': { retryLimit: 5, retryDelay: 30, retryBackoff: true, expireInSeconds: 1800 },
  'broadcast-ab-decide': { retryLimit: 3, retryDelay: 60, expireInSeconds: 600 },
  'broadcast-scheduler': { retryLimit: 0, retryDelay: 0, expireInSeconds: 120 },
  'segment-refresh': { retryLimit: 2, retryDelay: 30, expireInSeconds: 900 },
  'journey-run': { retryLimit: 0, retryDelay: 0, expireInSeconds: 300 },
  'automation-scheduler': { retryLimit: 0, retryDelay: 0, expireInSeconds: 300 },
  'webhook-deliver': { retryLimit: 0, retryDelay: 0, expireInSeconds: 300 },
};
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface QueueHealth {
  name: string;
  pending: number;
  active: number;
  failed: number;
}

export interface SendJobOptions {
  /** Adia o job (aquecimento, conta pausada). */
  startAfterSeconds?: number;
}

export interface JobQueue {
  send(name: QueueName, data: object, options?: SendJobOptions): Promise<void>;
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
      await this.boss.createQueue(
        name,
        QUEUE_OPTIONS[name] ?? { retryLimit: 3, retryDelay: 30, expireInSeconds: 3600 },
      );
    }
  }

  async send(name: QueueName, data: object, options: SendJobOptions = {}): Promise<void> {
    await this.boss.send(name, data, {
      ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
    });
  }

  /** Por padrão, um job por vez por fila neste processo (a importação já trabalha em lotes). */
  async work(
    name: QueueName,
    handler: (data: unknown) => Promise<void>,
    options: { concurrency?: number; pollingIntervalSeconds?: number } = {},
  ): Promise<void> {
    await this.boss.work<unknown>(
      name,
      {
        batchSize: 1,
        localConcurrency: options.concurrency ?? 1,
        ...(options.pollingIntervalSeconds ? { pollingIntervalSeconds: options.pollingIntervalSeconds } : {}),
      },
      async (jobs) => {
        for (const job of jobs) await handler(job.data);
      },
    );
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
  readonly sent: { name: QueueName; data: object; options: SendJobOptions }[] = [];
  /** Jobs adiados ficam aqui, sem rodar (os testes chamam `runDeferred`). */
  readonly deferred: { name: QueueName; data: object }[] = [];

  on(name: QueueName, handler: (data: object) => Promise<void>): void {
    this.#handlers.set(name, handler);
  }

  async send(name: QueueName, data: object, options: SendJobOptions = {}): Promise<void> {
    this.sent.push({ name, data, options });
    if (options.startAfterSeconds) {
      this.deferred.push({ name, data });
      return;
    }
    await this.#run(name, data);
  }

  /** Como numa fila de verdade, o erro do consumidor não volta para quem enfileirou. */
  async #run(name: QueueName, data: object): Promise<void> {
    try {
      await this.#handlers.get(name)?.(data);
    } catch (error) {
      this.failures.push({ name, data, error });
    }
  }

  readonly failures: { name: QueueName; data: object; error: unknown }[] = [];

  async runDeferred(): Promise<void> {
    const jobs = this.deferred.splice(0);
    for (const job of jobs) await this.#run(job.name, job.data);
  }

  health(): Promise<QueueHealth[]> {
    return Promise.resolve(Object.values(QUEUES).map((name) => ({ name, pending: 0, active: 0, failed: 0 })));
  }
}
