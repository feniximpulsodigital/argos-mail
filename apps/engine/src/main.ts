import { checkDatabase, createPool, loggerOptions, PgNonceStore } from '@argos/server-kit';
import { systemClock } from '@argos/shared/dates';
import pino from 'pino';
import { loadConfig } from './config.ts';
import { ConsoleAuthService } from './console/auth-service.ts';
import { createDatabase, migrateEngine } from './db/client.ts';
import { buildInternalApp } from './internal/internal-app.ts';
import { buildPublicApp } from './public-app.ts';
import { SiloService } from './silo/bootstrap.ts';
import { startHeartbeat } from './silo/heartbeat.ts';

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL, name: 'engine' });

const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_MAX, 'argos-engine');

await migrateEngine(pool);
log.info('migrations aplicadas');

const db = createDatabase(pool);
const nonceStore = new PgNonceStore(pool);
const silo = new SiloService(db, systemClock, config.PUBLIC_URL);

const publicApp = await buildPublicApp({
  version: config.ARGOS_VERSION,
  logger: loggerOptions(config.LOG_LEVEL),
  webRoot: config.WEB_ROOT,
  console: {
    auth: new ConsoleAuthService(db, systemClock, config.SESSION_TTL_HOURS),
    cookieSecure: config.COOKIE_SECURE,
  },
  account: silo,
});
const internalApp = buildInternalApp({
  version: config.ARGOS_VERSION,
  secrets: config.INTERNAL_API_SECRETS,
  nonceStore,
  checkDatabase: () => checkDatabase(pool),
  bootstrap: (body) => silo.bootstrap(body),
  silo,
  logger: loggerOptions(config.LOG_LEVEL),
});

await publicApp.listen({ host: config.HOST, port: config.PORT });
await internalApp.listen({ host: config.HOST, port: config.INTERNAL_PORT });

const purgeTimer = setInterval(() => {
  nonceStore.purgeExpired().catch((error: unknown) => {
    log.warn({ err: error }, 'falha ao limpar nonces expirados');
  });
}, 60_000);
purgeTimer.unref();

const [currentSecret] = config.INTERNAL_API_SECRETS;
const stopHeartbeat =
  config.MASTER_URL && config.TENANT_ID && currentSecret
    ? startHeartbeat({
        masterUrl: config.MASTER_URL,
        secret: currentSecret,
        tenantId: config.TENANT_ID,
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
  await Promise.allSettled([publicApp.close(), internalApp.close()]);
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}
