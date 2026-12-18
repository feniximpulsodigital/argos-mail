import pino from 'pino';
import { loadConfig } from './config.ts';
import { checkDatabase, createDatabase, createPool, runMigrations } from './db/client.ts';
import { loggerOptions } from '@argos/server-kit';
import { buildInternalApp } from './internal/internal-app.ts';
import { PgNonceStore } from './internal/pg-nonce-store.ts';
import { buildPublicApp } from './public-app.ts';

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL, name: 'engine' });

const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_MAX);
const db = createDatabase(pool);

await runMigrations(pool);
log.info('migrations aplicadas');

const nonceStore = new PgNonceStore(db);

const publicApp = await buildPublicApp({
  version: config.ARGOS_VERSION,
  logger: loggerOptions(config.LOG_LEVEL),
  webRoot: config.WEB_ROOT,
});
const internalApp = buildInternalApp({
  version: config.ARGOS_VERSION,
  secrets: config.INTERNAL_API_SECRETS,
  nonceStore,
  checkDatabase: () => checkDatabase(pool),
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

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'encerrando');
  clearInterval(purgeTimer);
  await Promise.allSettled([publicApp.close(), internalApp.close()]);
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}
