import { SesSendingAdapter, SmtpSendingAdapter, SnsVerifier, type SendingAdapter } from '@argos/email';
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
import {
  AdapterSystemMailer,
  MasterRelaySystemMailer,
  NullSystemMailer,
  type SystemMailer,
} from './mail/system-mail.ts';
import { RetryableSendFailure } from './sending/dispatcher.ts';
import { LocalDomainRegistry } from './sending/domains.ts';
import { S3ObjectStore } from './files/store.ts';
import { buildPublicApp } from './public-app.ts';
import { startHeartbeat } from './silo/heartbeat.ts';
import { MasterClient, type MasterLink } from './silo/master-client.ts';

const importJobSchema = z.object({ import_id: z.uuid() });
const sendJobSchema = z.object({ message_id: z.uuid() });
const broadcastJobSchema = z.object({ broadcast_id: z.uuid() });
const segmentJobSchema = z.object({ segment_id: z.uuid().optional() });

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

const [currentSecret] = config.INTERNAL_API_SECRETS;
const master: MasterLink | null =
  config.MASTER_URL && config.TENANT_ID && currentSecret
    ? { masterUrl: config.MASTER_URL, secret: currentSecret, tenantId: config.TENANT_ID }
    : null;
const masterClient = master ? new MasterClient(master) : null;

const smtpAdapter = config.SMTP_URL ? new SmtpSendingAdapter(config.SMTP_URL) : null;
// Emails de sistema: SMTP de dev; em produção, pelo master (identidade da plataforma).
const mailer: SystemMailer = smtpAdapter
  ? new AdapterSystemMailer(
      smtpAdapter,
      { email: config.MAIL_FROM, name: config.MAIL_FROM_NAME },
      config.TENANT_ID ?? 'dev',
    )
  : masterClient
    ? new MasterRelaySystemMailer(masterClient)
    : new NullSystemMailer();

// Envio dos clientes: SES da plataforma quando o master passou a credencial; senão o SMTP de dev.
const sesConfigured =
  config.SES_REGION &&
  config.SES_TENANT_NAME &&
  config.SES_CONFIGURATION_SET &&
  config.SES_ACCESS_KEY_ID &&
  config.SES_SECRET_ACCESS_KEY;
const sendingAdapter: SendingAdapter | null = sesConfigured
  ? new SesSendingAdapter({
      region: config.SES_REGION ?? '',
      tenantName: config.SES_TENANT_NAME ?? '',
      configurationSetName: config.SES_CONFIGURATION_SET ?? '',
      credentials: { accessKeyId: config.SES_ACCESS_KEY_ID ?? '', secretAccessKey: config.SES_SECRET_ACCESS_KEY ?? '' },
    })
  : smtpAdapter;
log.info({ provider: sendingAdapter?.provider ?? 'nenhum' }, 'provedor de envio');

const services = createServices({
  db,
  clock: systemClock,
  encryptionKey: config.SILO_ENCRYPTION_KEY,
  mailer,
  queue,
  publicUrl: config.PUBLIC_URL,
  sessionTtlHours: config.SESSION_TTL_HOURS,
  master: masterClient,
  sending: { adapter: sendingAdapter, tenantId: config.TENANT_ID ?? 'dev' },
  // Sem master (dev isolado), domínios verificam na hora por um registro local.
  domainRegistry: masterClient ?? new LocalDomainRegistry(),
  snsVerifier: config.SNS_TOPIC_ARNS.length > 0 ? new SnsVerifier({ topicArns: config.SNS_TOPIC_ARNS }) : null,
  outbound: { allowPrivateNetworks: config.OUTBOUND_ALLOW_PRIVATE_NETWORKS },
  aiAllowPrivateBaseUrl: config.AI_ALLOW_PRIVATE_BASE_URL,
  files: {
    store:
      config.S3_BUCKET && config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
        ? new S3ObjectStore({
            bucket: config.S3_BUCKET,
            region: config.S3_REGION,
            endpoint: config.S3_ENDPOINT,
            forcePathStyle: config.S3_FORCE_PATH_STYLE,
            accessKeyId: config.S3_ACCESS_KEY_ID,
            secretAccessKey: config.S3_SECRET_ACCESS_KEY,
          })
        : null,
    keyPrefix: config.TENANT_ID ?? 'dev',
    cdnBaseUrl: config.FILES_CDN_URL ?? null,
  },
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
  const dispatch = async (data: unknown) => {
    try {
      await services.dispatcher.dispatch(sendJobSchema.parse(data).message_id);
    } catch (error) {
      if (error instanceof RetryableSendFailure) log.warn({ err: error }, 'envio adiado para nova tentativa');
      throw error;
    }
  };
  // Filas separadas: o transacional tem os próprios consumidores e nunca espera o marketing.
  await queue.work(QUEUES.sendTransactional, dispatch, {
    concurrency: config.SEND_CONCURRENCY_TRANSACTIONAL,
    pollingIntervalSeconds: 1,
  });
  await queue.work(QUEUES.sendMarketing, dispatch, { concurrency: config.SEND_CONCURRENCY_MARKETING });
  await queue.work(QUEUES.domainCheck, async () => {
    const result = await services.domains.checkPending();
    if (result.checked > 0) log.info(result, 'verificação de domínios');
    const consoleDomain = await services.branding.checkConsoleDomain();
    if (consoleDomain === 'active' || consoleDomain === 'failed') log.info({ consoleDomain }, 'domínio do console');
  });
  await queue.schedule(QUEUES.domainCheck, '*/5 * * * *');

  // Campanhas: um lote por job; o próximo lote entra na fila assim que este termina.
  await queue.work(
    QUEUES.broadcastSend,
    async (data) => {
      const { broadcast_id: broadcastId } = broadcastJobSchema.parse(data);
      const outcome = await services.broadcasts.sendChunk(broadcastId);
      if (outcome === 'more') await queue.send(QUEUES.broadcastSend, { broadcast_id: broadcastId });
      if (outcome === 'done') log.info({ broadcastId }, 'campanha concluída');
    },
    { concurrency: config.SEND_CONCURRENCY_MARKETING },
  );
  await queue.work(QUEUES.broadcastAbDecide, async (data) => {
    await services.broadcasts.decideAb(broadcastJobSchema.parse(data).broadcast_id);
  });
  await queue.work(QUEUES.broadcastScheduler, async () => {
    const started = await services.broadcasts.startDue();
    if (started > 0) log.info({ started }, 'campanhas agendadas iniciadas');
  });
  await queue.schedule(QUEUES.broadcastScheduler, '* * * * *');

  // Segmentos: o recálculo de um segmento recém-editado entra na fila; os marcados, a cada minuto.
  await queue.work(QUEUES.segmentRefresh, async (data) => {
    const { segment_id: segmentId } = segmentJobSchema.parse(data);
    if (segmentId) await services.segments.compute(segmentId);
    else await services.segments.refreshDirty();
  });
  // Automações: a cada minuto, gatilhos por data, segmentos marcados e jornadas vencidas.
  await queue.work(QUEUES.automationScheduler, async () => {
    const entered = await services.automations.runDateTriggers();
    if (entered > 0) log.info({ entered }, 'gatilhos por data');
    await services.segments.refreshDirty();
    await services.automations.runDue();
  });
  await queue.schedule(QUEUES.automationScheduler, '* * * * *');
  await queue.work(QUEUES.journeyRun, async () => {
    await services.automations.runDue();
  });
  // Entre um minuto e outro, um laço curto pega as jornadas que acabaram de entrar (espera "0").
  let journeysRunning = false;
  const journeyTimer = setInterval(() => {
    if (journeysRunning) return;
    journeysRunning = true;
    services.automations
      .runDue({ budgetMs: 4000 })
      .catch((error: unknown) => {
        log.warn({ err: error }, 'falha ao rodar jornadas');
      })
      .finally(() => {
        journeysRunning = false;
      });
  }, 5000);
  journeyTimer.unref();

  // Webhooks de saída: o job de minuto em minuto é a rede de segurança; o laço curto entrega rápido.
  await queue.work(QUEUES.webhookDeliver, async () => {
    await services.webhooks.deliverDue();
  });
  await queue.schedule(QUEUES.webhookDeliver, '* * * * *');
  let webhooksRunning = false;
  const webhookTimer = setInterval(() => {
    if (webhooksRunning) return;
    webhooksRunning = true;
    services.webhooks
      .deliverDue({ budgetMs: 4000 })
      .catch((error: unknown) => {
        log.warn({ err: error }, 'falha ao entregar webhooks');
      })
      .finally(() => {
        webhooksRunning = false;
      });
  }, 3000);
  webhookTimer.unref();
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
