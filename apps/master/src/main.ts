import { createPool, loggerOptions, PgNonceStore, SecretBox } from '@argos/server-kit';
import { systemClock } from '@argos/shared/dates';
import pino from 'pino';
import { buildMasterApp } from './app.ts';
import { systemActor } from './auth/permissions.ts';
import { loadConfig } from './config.ts';
import { createServices } from './context.ts';
import { createDatabase, migrateMaster } from './db/client.ts';
import { startJobs } from './jobs/boss.ts';
import { SmtpMailer } from './mail/mailer.ts';
import { DockerLocalOrchestrator } from './orchestrator/docker-local.ts';
import { EasypanelOrchestrator } from './orchestrator/easypanel.ts';
import { FakeAwsProvisioner } from './provisioning/aws.ts';

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL, name: 'master' });

const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_MAX, 'argos-master');
await migrateMaster(pool);
log.info('migrations aplicadas');

const db = createDatabase(pool);
const secretBox = SecretBox.fromKey(config.MASTER_ENCRYPTION_KEY);
const dockerLocal = new DockerLocalOrchestrator({ publicScheme: config.SILO_PUBLIC_SCHEME });

const services = createServices({
  db,
  pool,
  clock: systemClock,
  secretBox,
  sessionTtlHours: config.SESSION_TTL_HOURS,
  orchestratorFor: (server) =>
    server.kind === 'docker_local'
      ? dockerLocal
      : new EasypanelOrchestrator({
          apiUrl: server.apiUrl ?? '',
          token: services.servers.decryptToken(server),
          backupStorageProviderId: server.backupStorageProviderId,
        }),
  // Recursos AWS reais (SES/SNS/IAM) entram na Fase 5.
  aws: new FakeAwsProvisioner(),
  mailer: new SmtpMailer(config.SMTP_URL, config.MAIL_FROM),
  provisioning: {
    siloBaseDomain: config.SILO_BASE_DOMAIN,
    publicScheme: config.SILO_PUBLIC_SCHEME,
    engineImage: config.ENGINE_IMAGE,
    masterInternalUrl: config.MASTER_INTERNAL_URL,
    healthTimeoutMs: 180_000,
    healthPollMs: 2_000,
  },
});

const seeded = await services.plans.seed(systemActor('semente'));
if (seeded > 0) log.info({ seeded }, 'planos da semente criados');
if (config.NODE_ENV !== 'production') await services.servers.ensureDockerLocal();

const jobs = await startJobs({
  connectionString: config.DATABASE_URL,
  provisioning: services.provisioning,
  monitor: services.monitor,
  runWorkers: config.RUN_WORKERS,
  onError: (error) => {
    log.error({ err: error }, 'erro na fila de jobs');
  },
});
services.provisioning.setQueue(jobs.queue);

const nonceStore = new PgNonceStore(pool);
const app = await buildMasterApp({
  version: config.ARGOS_VERSION,
  services,
  db,
  secretBox,
  nonceStore,
  clock: systemClock,
  cookieSecure: config.COOKIE_SECURE,
  logger: loggerOptions(config.LOG_LEVEL),
  webRoot: config.WEB_ROOT,
});
await app.listen({ host: config.HOST, port: config.PORT });

const purgeTimer = setInterval(() => {
  nonceStore.purgeExpired().catch((error: unknown) => {
    log.warn({ err: error }, 'falha ao limpar nonces expirados');
  });
}, 60_000);
purgeTimer.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'encerrando');
  clearInterval(purgeTimer);
  await app.close();
  await jobs.stop();
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}
