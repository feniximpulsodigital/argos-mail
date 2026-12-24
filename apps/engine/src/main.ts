import { SmtpSendingAdapter } from '@argos/email';
import { checkDatabase, createPool, loggerOptions, PgNonceStore } from '@argos/server-kit';
import { systemClock } from '@argos/shared/dates';
import pino from 'pino';
import { z } from 'zod';
import { loadConfig } from './config.ts';
import { createServices, internalAccountOf } from './context.ts';
import { createDatabase, migrateEngine } from './db/client.ts';
import { buildInternalApp } from './internal/internal-app.ts';
import { runDailyMaintenance } from './jobs/daily.ts';
import { PgBossQueue, QUEUES } from './jobs/queue.ts';
import { AdapterSystemMailer, NullSystemMailer, type SystemMailer } from './mail/system-mail.ts';
import { buildPublicApp } from './public-app.ts';
import { startHeartbeat } from './silo/heartbeat.ts';
import { MasterClient, type MasterLink } from './silo/master-client.ts';

const importJobSchema = z.object({ import_id: z.uuid() });

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL, name: 'engine' });

const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_MAX, 'argos-engine');

await migrateEngine(pool);
log.info('migrations aplicadas');

const db = createDatabase(pool);
const nonceStore = new PgNonceStore(pool);
const queue = new PgBossQueue(config.DATABASE_URL, (error) => {
  log.error({ err: error }, 'erro na fila de jobs');
});
await queue.start();

const mailer: SystemMailer = config.SMTP_URL
  ? new AdapterSystemMailer(
      new SmtpSendingAdapter(config.SMTP_URL),
      { email: config.MAIL_FROM, name: config.MAIL_FROM_NAME },
      config.TENANT_ID ?? 'dev',
    )
  : new NullSystemMailer();

const [currentSecret] = config.INTERNAL_API_SECRETS;
const master: MasterLink | null =
  config.MASTER_URL && config.TENANT_ID && currentSecret
    ? { masterUrl: config.MASTER_URL, secret: currentSecret, tenantId: config.TENANT_ID }
    : null;
const masterClient = master ? new MasterClient(master) : null;

const services = createServices({
  db,
  clock: systemClock,
  encryptionKey: config.SILO_ENCRYPTION_KEY,
  mailer,
  queue,
  publicUrl: config.PUBLIC_URL,
  sessionTtlHours: config.SESSION_TTL_HOURS,
  master: masterClient,
});

const runsHttp = config.ENGINE_ROLE !== 'worker';
const runsWorkers = config.ENGINE_ROLE !== 'api';

const publicApp = runsHttp
  ? await buildPublicApp({
      version: config.ARGOS_VERSION,
      logger: loggerOptions(config.LOG_LEVEL),
      webRoot: config.WEB_ROOT,
      services,
      cookieSecure: config.COOKIE_SECURE,
    })
  : null;
const internalApp = buildInternalApp({
  version: config.ARGOS_VERSION,
  secrets: config.INTERNAL_API_SECRETS,
  nonceStore,
  checkDatabase: () => checkDatabase(pool),
  bootstrap: (body) => services.silo.bootstrap(body),
  silo: services.silo,
  account: internalAccountOf(services),
  queues: () => queue.health(),
  logger: loggerOptions(config.LOG_LEVEL),
});

if (runsWorkers) {
  await queue.work(QUEUES.contactImport, (data) => services.imports.process(importJobSchema.parse(data).import_id));
  await queue.work(QUEUES.dailyMaintenance, async () => {
    const result = await runDailyMaintenance(services, masterClient);
    log.info(result, 'manutenção diária concluída');
  });
  await queue.schedule(QUEUES.dailyMaintenance, '15 3 * * *');
}

if (publicApp) await publicApp.listen({ host: config.HOST, port: config.PORT });
await internalApp.listen({ host: config.HOST, port: config.INTERNAL_PORT });

const purgeTimer = setInterval(() => {
  nonceStore.purgeExpired().catch((error: unknown) => {
    log.warn({ err: error }, 'falha ao limpar nonces expirados');
  });
}, 60_000);
purgeTimer.unref();

const stopHeartbeat = master
  ? startHeartbeat({
      masterUrl: master.masterUrl,
      secret: master.secret,
      tenantId: master.tenantId,
      version: config.ARGOS_VERSION,
      intervalMs: config.HEARTBEAT_INTERVAL_SECONDS * 1000,
      checkHealthy: async () => (await checkDatabase(pool)).ok,
      onError: (error) => {
        log.warn({ err: error }, 'falha ao enviar heartbeat ao master');
      },
    })
  : () => undefined;

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'encerrando');
  clearInterval(purgeTimer);
  stopHeartbeat();
  await Promise.allSettled([publicApp?.close(), internalApp.close()]);
  await queue.stop();
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}
