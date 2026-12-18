import { loggerOptions } from '@argos/server-kit';
import { buildMasterApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const app = await buildMasterApp({
  version: config.ARGOS_VERSION,
  logger: loggerOptions(config.LOG_LEVEL),
  webRoot: config.WEB_ROOT,
});

await app.listen({ host: config.HOST, port: config.PORT });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, 'encerrando');
    void app.close();
  });
}
