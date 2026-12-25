/**
 * Provisionamento idempotente em passos persistidos (seção 3.3). Cada execução grava seus passos em
 * `provisioning_steps`; reexecutar pula o que já deu certo e continua do passo que falhou. Um passo
 * que estava "rodando" quando o processo morreu é simplesmente executado de novo — por isso todo
 * passo é idempotente.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import {
  callInternal,
  engineInternalRoutes,
  healthResponseSchema,
  type HealthResponse,
  type LimitsBody,
} from '@argos/shared/internal-api';
import { generateEncryptionKey, generateToken, problems, type SecretBox } from '@argos/server-kit';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type pg from 'pg';
import { recordAudit, requirePermission } from '../audit/service.ts';
import { systemActor, type Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import type { PlatformDns } from '../dns/platform-dns.ts';
import { engineVersions, plans, provisioningRuns, provisioningSteps, silos, tenants } from '../db/schema.ts';
import type { Mailer } from '../mail/mailer.ts';
import { welcomeEmail } from '../mail/templates.ts';
import type { AlertsService } from '../monitoring/alerts.ts';
import { projectNameFor, type Orchestrator, type SiloSpec } from '../orchestrator/types.ts';
import type { ServersService } from '../servers/service.ts';
import type { TenantsService } from '../tenants/service.ts';
import type { AwsProvisioner, SiloCredentials } from './aws.ts';
import { PROVISION_STEPS, type ProvisionStep } from './steps.ts';
import { aiPolicyFor, type TenantAiPolicy } from '../ai/service.ts';

export type RunRow = typeof provisioningRuns.$inferSelect;
export type StepRow = typeof provisioningSteps.$inferSelect;
type TenantRow = typeof tenants.$inferSelect;
type PlanRow = typeof plans.$inferSelect;
type SiloRow = typeof silos.$inferSelect;

/** Fila de jobs (pg-boss em produção; execução direta nos testes). */
export interface ProvisioningQueue {
  enqueue(runId: string): Promise<void>;
}

export interface ProvisioningConfig {
  siloBaseDomain: string;
  publicScheme: 'http' | 'https';
  engineImage: string;
  masterInternalUrl: string;
  /** SMTP passado aos engines (dev: Mailpit). Em produção, vazio: o envio sai pelo SES. */
  siloSmtpUrl?: string | undefined;
  /** Quanto esperar o `/internal/health` ficar verde. */
  healthTimeoutMs: number;
  healthPollMs: number;
}

export interface ProvisioningDeps {
  db: Database;
  pool: pg.Pool;
  clock: Clock;
  secretBox: SecretBox;
  servers: ServersService;
  tenants: TenantsService;
  alerts: AlertsService;
  aws: AwsProvisioner;
  mailer: Mailer;
  config: ProvisioningConfig;
  /** DNS da plataforma (produção com vários servidores); nulo = o DNS é cuidado fora do master. */
  platformDns?: PlatformDns | null;
  fetch?: typeof fetch;
}

/** Erro de passo com mensagem própria para o painel. */
export class StepError extends Error {
  override readonly name = 'StepError';
}

const ADVISORY_LOCK_CLASS = 7_120_003;
const system = systemActor('provisionamento');

interface StepContext {
  tenant: TenantRow;
  plan: PlanRow;
  outputs: Partial<Record<ProvisionStep, Record<string, unknown>>>;
}

/** Limites do plano + política de IA (chave geral da plataforma e bloqueio do cliente). */
export function limitsBodyFor(plan: PlanRow, ai: TenantAiPolicy): LimitsBody {
  return {
    plan: { id: plan.id, name: plan.name },
    limits: plan.limits,
    features: { ...plan.features, ai_enabled: plan.features.ai_enabled && ai.enabled },
    ai: ai.policy,
    overage_enabled: plan.overage.enabled,
    sending_rate_per_second: plan.sendingRatePerSecond,
  };
}

export class ProvisioningService {
  readonly #deps: ProvisioningDeps;
  #queue: ProvisioningQueue | null = null;

  constructor(deps: ProvisioningDeps) {
    this.#deps = deps;
  }

  /** A fila é ligada depois (ela mesma chama `execute`). */
  setQueue(queue: ProvisioningQueue): void {
    this.#queue = queue;
  }

  /**
   * Abre uma execução para o tenant (ou devolve a que já está aberta) e a coloca na fila. Vale para
   * o primeiro provisionamento (`provisioning`) e para reprovisionar um silo ativo.
   */
  async start(actor: Actor, tenantId: string): Promise<RunRow> {
    const { db } = this.#deps;
    await requirePermission(db, actor, 'provisioning.run', {
      action: 'provisioning.start',
      targetType: 'tenant',
      targetId: tenantId,
    });
    const run = await db.transaction(async (tx) => {
      const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, tenantId)).for('update');
      if (!tenant) throw problems.notFound('Cliente não encontrado.');
      if (tenant.status !== 'provisioning' && tenant.status !== 'active') {
        throw problems.conflict(`Não é possível provisionar um cliente em "${tenant.status}".`);
      }
      const [open] = await tx
        .select()
        .from(provisioningRuns)
        .where(and(eq(provisioningRuns.tenantId, tenantId), inArray(provisioningRuns.status, ['pending', 'running'])));
      if (open) return open;

      const id = uuidv7();
      const [created] = await tx.insert(provisioningRuns).values({ id, tenantId, kind: 'provision' }).returning();
      await tx
        .insert(provisioningSteps)
        .values(PROVISION_STEPS.map((step, position) => ({ runId: id, step, position })));
      await recordAudit(tx, actor, {
        action: 'provisioning.start',
        targetType: 'tenant',
        targetId: tenantId,
        details: { run_id: id },
      });
      if (!created) throw new Error('falha ao criar a execução');
      return created;
    });
    await this.#enqueue(run.id);
    return run;
  }

  /** Reexecuta uma execução que falhou, a partir do passo que falhou. */
  async retry(actor: Actor, runId: string): Promise<RunRow> {
    const { db } = this.#deps;
    const run = await this.getRun(runId);
    await requirePermission(db, actor, 'provisioning.run', {
      action: 'provisioning.retry',
      targetType: 'tenant',
      targetId: run.run.tenantId,
    });
    if (run.run.status !== 'failed') throw problems.conflict('Só uma execução com falha pode ser reexecutada.');
    const [updated] = await db
      .update(provisioningRuns)
      .set({ status: 'pending', error: null, finishedAt: null })
      .where(and(eq(provisioningRuns.id, runId), eq(provisioningRuns.status, 'failed')))
      .returning();
    if (!updated) throw problems.conflict('A execução mudou de estado; recarregue a página.');
    await recordAudit(db, actor, {
      action: 'provisioning.retry',
      targetType: 'tenant',
      targetId: run.run.tenantId,
      details: { run_id: runId },
    });
    await this.#enqueue(runId);
    return updated;
  }

  async listRuns(tenantId: string): Promise<RunRow[]> {
    return this.#deps.db
      .select()
      .from(provisioningRuns)
      .where(eq(provisioningRuns.tenantId, tenantId))
      .orderBy(desc(provisioningRuns.createdAt))
      .limit(50);
  }

  async getRun(runId: string): Promise<{ run: RunRow; steps: StepRow[] }> {
    const { db } = this.#deps;
    const [run] = await db.select().from(provisioningRuns).where(eq(provisioningRuns.id, runId));
    if (!run) throw problems.notFound('Execução de provisionamento não encontrada.');
    const steps = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.runId, runId))
      .orderBy(asc(provisioningSteps.position));
    return { run, steps };
  }

  /**
   * Executa (ou continua) uma execução. Um advisory lock de sessão garante um único executor por
   * execução; se o processo morrer, a conexão cai e o lock é solto sozinho.
   */
  async execute(runId: string): Promise<RunRow['status']> {
    const { pool, db, clock } = this.#deps;
    const client = await pool.connect();
    try {
      const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked', [
        ADVISORY_LOCK_CLASS,
        runId,
      ]);
      if (!lock.rows[0]?.locked) return 'running';
      try {
        const { run, steps } = await this.getRun(runId);
        if (run.status === 'succeeded') return 'succeeded';
        await db
          .update(provisioningRuns)
          .set({ status: 'running', startedAt: run.startedAt ?? clock.now(), error: null })
          .where(eq(provisioningRuns.id, runId));
        return await this.#runSteps(run, steps);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1, hashtext($2))', [ADVISORY_LOCK_CLASS, runId]);
      }
    } finally {
      client.release();
    }
  }

  // -------------------------------------------------------------------------------------------

  async #enqueue(runId: string): Promise<void> {
    if (!this.#queue) throw new Error('fila de provisionamento não configurada');
    await this.#queue.enqueue(runId);
  }

  async #runSteps(run: RunRow, steps: StepRow[]): Promise<RunRow['status']> {
    const { db, clock } = this.#deps;
    const outputs: StepContext['outputs'] = {};
    for (const step of steps) if (step.output) outputs[step.step as ProvisionStep] = step.output;

    for (const step of steps) {
      if (step.status === 'succeeded') continue;
      const name = step.step as ProvisionStep;
      await db
        .update(provisioningSteps)
        .set({ status: 'running', attempts: step.attempts + 1, startedAt: clock.now(), error: null, finishedAt: null })
        .where(and(eq(provisioningSteps.runId, run.id), eq(provisioningSteps.step, name)));
      try {
        const context = await this.#context(run.tenantId, outputs);
        const output = await this.#handlers[name](context);
        outputs[name] = output;
        await db
          .update(provisioningSteps)
          .set({ status: 'succeeded', output, finishedAt: clock.now() })
          .where(and(eq(provisioningSteps.runId, run.id), eq(provisioningSteps.step, name)));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await db
          .update(provisioningSteps)
          .set({ status: 'failed', error: message.slice(0, 2000), finishedAt: clock.now() })
          .where(and(eq(provisioningSteps.runId, run.id), eq(provisioningSteps.step, name)));
        await db
          .update(provisioningRuns)
          .set({ status: 'failed', error: `${name}: ${message}`.slice(0, 2000), finishedAt: clock.now() })
          .where(eq(provisioningRuns.id, run.id));
        await this.#deps.tenants.recordProvisioningEvent(
          system,
          run.tenantId,
          `Provisionamento falhou no passo ${name}`,
          {
            run_id: run.id,
            step: name,
            error: message.slice(0, 500),
          },
        );
        await this.#deps.alerts.open({
          dedupeKey: `provisioning_failed:${run.tenantId}`,
          kind: 'provisioning_failed',
          severity: 'critical',
          message: `Provisionamento falhou no passo ${name}: ${message.slice(0, 300)}`,
          tenantId: run.tenantId,
        });
        return 'failed';
      }
    }

    await db
      .update(provisioningRuns)
      .set({ status: 'succeeded', finishedAt: clock.now() })
      .where(eq(provisioningRuns.id, run.id));
    await this.#deps.alerts.resolveKey(`provisioning_failed:${run.tenantId}`);
    await this.#deps.tenants.recordProvisioningEvent(system, run.tenantId, 'Provisionamento concluído', {
      run_id: run.id,
    });
    return 'succeeded';
  }

  async #context(tenantId: string, outputs: StepContext['outputs']): Promise<StepContext> {
    const [row] = await this.#deps.db
      .select({ tenant: tenants, plan: plans })
      .from(tenants)
      .innerJoin(plans, eq(plans.id, tenants.planId))
      .where(eq(tenants.id, tenantId));
    if (!row) throw new StepError('cliente não encontrado');
    return { ...row, outputs };
  }

  async #silo(tenantId: string): Promise<SiloRow> {
    const silo = await this.#deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId) });
    if (!silo) throw new StepError('silo ainda não registrado (o passo generate_secrets não rodou)');
    return silo;
  }

  /** Aponta o host do silo para o IP do servidor dele (só com DNS da plataforma configurado). */
  async #pointDns(silo: SiloRow, publicUrl: string): Promise<string> {
    const dns = this.#deps.platformDns;
    if (!dns) return 'not_configured';
    const server = await this.#deps.servers.get(silo.serverId);
    if (!server.publicIpv4) return 'server_without_ip';
    return dns.pointA(new URL(publicUrl).hostname, server.publicIpv4);
  }

  async #orchestrator(silo: SiloRow): Promise<Orchestrator> {
    return this.#deps.servers.orchestratorFor(await this.#deps.servers.get(silo.serverId));
  }

  #spec(context: StepContext, silo: SiloRow): SiloSpec {
    const { config, secretBox } = this.#deps;
    const publicHost = `${context.tenant.slug}.${config.siloBaseDomain}`;
    const publicUrl = `${config.publicScheme}://${publicHost}`;
    return {
      slug: context.tenant.slug,
      projectName: silo.projectName,
      engineImage: silo.engineImage,
      publicHost,
      resources: context.plan.resources,
      databasePassword: secretBox.decrypt(silo.dbPasswordEnc),
      engineEnv: {
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
        TENANT_ID: context.tenant.id,
        TENANT_SLUG: context.tenant.slug,
        PUBLIC_URL: publicUrl,
        MASTER_URL: config.masterInternalUrl,
        INTERNAL_API_SECRETS: secretBox.decrypt(silo.internalSecretEnc),
        SILO_ENCRYPTION_KEY: secretBox.decrypt(silo.encryptionKeyEnc),
        COOKIE_SECURE: String(config.publicScheme === 'https'),
        ...(config.siloSmtpUrl ? { SMTP_URL: config.siloSmtpUrl } : {}),
        ...this.#sesEnv(silo),
      },
    };
  }

  /** Sem credencial (modo fake) o engine envia pelo SMTP de dev (Mailpit). */
  #sesEnv(silo: SiloRow): Record<string, string> {
    if (!silo.sesCredentialsEnc || !silo.sesRegion || !silo.sesTenantName || !silo.sesConfigurationSet) return {};
    const credentials = JSON.parse(this.#deps.secretBox.decrypt(silo.sesCredentialsEnc)) as SiloCredentials;
    return {
      SES_REGION: silo.sesRegion,
      SES_TENANT_NAME: silo.sesTenantName,
      SES_CONFIGURATION_SET: silo.sesConfigurationSet,
      SES_ACCESS_KEY_ID: credentials.accessKeyId,
      SES_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      ...(silo.snsTopicArn ? { SNS_TOPIC_ARNS: silo.snsTopicArn } : {}),
    };
  }

  /** Chama `/internal/health` do silo (usado também pelo monitoramento). */
  async checkHealth(silo: SiloRow): Promise<HealthResponse> {
    if (!silo.internalUrl) throw new StepError('silo sem URL interna');
    return callInternal({
      baseUrl: silo.internalUrl,
      secret: this.#deps.secretBox.decrypt(silo.internalSecretEnc),
      method: 'GET',
      path: engineInternalRoutes.health.path,
      response: healthResponseSchema,
      timeoutMs: 10_000,
      ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}),
    });
  }

  readonly #handlers: Record<ProvisionStep, (context: StepContext) => Promise<Record<string, unknown>>> = {
    select_server: async ({ tenant }) => {
      const existing = await this.#deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenant.id) });
      if (existing) return { server_id: existing.serverId, reused: true };
      const server = await this.#deps.servers.select();
      return { server_id: server.id, server_name: server.name };
    },

    generate_secrets: async ({ tenant, outputs }) => {
      const { db, secretBox, config } = this.#deps;
      const preferredId = outputs.select_server?.['server_id'];
      if (typeof preferredId !== 'string') throw new StepError('servidor não escolhido');
      // A vaga no servidor é confirmada e ocupada na mesma transação (limite de silos sem corrida).
      return db.transaction(async (tx) => {
        const existing = await tx.query.silos.findFirst({ where: eq(silos.tenantId, tenant.id) });
        if (existing) return { generated: false, server_id: existing.serverId };
        const server = await this.#deps.servers.allocate(tx, preferredId);
        // Silo novo nasce na versão padrão do engine (registro de versões); sem ela, na ENGINE_IMAGE.
        const [defaultVersion] = await tx
          .select({ image: engineVersions.image })
          .from(engineVersions)
          .where(eq(engineVersions.isDefault, true));
        await tx.insert(silos).values({
          tenantId: tenant.id,
          serverId: server.id,
          projectName: projectNameFor(tenant.slug),
          engineImage: defaultVersion?.image ?? config.engineImage,
          encryptionKeyEnc: secretBox.encrypt(generateEncryptionKey()),
          internalSecretEnc: secretBox.encrypt(generateToken(32)),
          dbPasswordEnc: secretBox.encrypt(generateToken(24)),
        });
        return { generated: true, server_id: server.id };
      });
    },

    aws_resources: async ({ tenant }) => {
      const silo = await this.#silo(tenant.id);
      const resources = await this.#deps.aws.ensureTenantResources(tenant.slug, {
        needsCredentials: !this.#deps.aws.fake && silo.sesCredentialsEnc === null,
      });
      await this.#deps.db
        .update(silos)
        .set({
          sesRegion: resources.region,
          sesTenantName: resources.sesTenantName,
          sesConfigurationSet: resources.configurationSetName,
          snsTopicArn: resources.snsTopicArn,
          ...(resources.credentials
            ? { sesCredentialsEnc: this.#deps.secretBox.encrypt(JSON.stringify(resources.credentials)) }
            : {}),
        })
        .where(eq(silos.tenantId, tenant.id));
      return {
        fake: this.#deps.aws.fake,
        ses_tenant_name: resources.sesTenantName,
        configuration_set: resources.configurationSetName,
        sns_topic_arn: resources.snsTopicArn,
      };
    },

    create_project: async (context) => {
      const silo = await this.#silo(context.tenant.id);
      await (await this.#orchestrator(silo)).ensureProject(this.#spec(context, silo));
      return { project: silo.projectName };
    },

    create_database: async (context) => {
      const silo = await this.#silo(context.tenant.id);
      await (await this.#orchestrator(silo)).ensureDatabase(this.#spec(context, silo));
      return {};
    },

    create_engine: async (context) => {
      const silo = await this.#silo(context.tenant.id);
      await (await this.#orchestrator(silo)).ensureEngine(this.#spec(context, silo));
      return { image: silo.engineImage };
    },

    create_domain: async (context) => {
      const silo = await this.#silo(context.tenant.id);
      const orchestrator = await this.#orchestrator(silo);
      const spec = this.#spec(context, silo);
      const { publicUrl } = await orchestrator.ensureDomain(spec);
      const internalUrl = await orchestrator.internalUrl(spec);
      await this.#deps.db.update(silos).set({ publicUrl, internalUrl }).where(eq(silos.tenantId, silo.tenantId));
      return { public_url: publicUrl, dns: await this.#pointDns(silo, publicUrl) };
    },

    wait_healthy: async ({ tenant }) => {
      const { config, clock, db } = this.#deps;
      const deadline = Date.now() + config.healthTimeoutMs;
      for (;;) {
        // Relê o silo a cada tentativa: a porta interna pode mudar se o engine for recriado.
        const silo = await this.#silo(tenant.id);
        const probe = await this.checkHealth(silo).then(
          (health) => ({ health, problem: health.status === 'ok' ? null : `status ${health.status}` }),
          (error: unknown) => ({ health: null, problem: error instanceof Error ? error.message : String(error) }),
        );
        if (probe.health && probe.problem === null) {
          const { health } = probe;
          await db
            .update(silos)
            .set({ lastHealth: health, lastHealthOk: true, lastHealthAt: clock.now(), engineVersion: health.version })
            .where(eq(silos.tenantId, tenant.id));
          return { version: health.version };
        }
        if (Date.now() > deadline) {
          throw new StepError(`o engine não ficou saudável a tempo (${probe.problem ?? 'sem resposta'})`);
        }
        await new Promise((resolve) => setTimeout(resolve, config.healthPollMs));
      }
    },

    bootstrap: async ({ tenant, plan }) => {
      const silo = await this.#silo(tenant.id);
      if (!silo.internalUrl) throw new StepError('silo sem URL interna');
      const response = await callInternal({
        baseUrl: silo.internalUrl,
        secret: this.#deps.secretBox.decrypt(silo.internalSecretEnc),
        method: 'POST',
        path: engineInternalRoutes.bootstrap.path,
        body: {
          tenant: { id: tenant.id, slug: tenant.slug, display_name: tenant.displayName },
          owner: { email: tenant.contactEmail, name: tenant.contactName },
          settings: limitsBodyFor(plan, await aiPolicyFor(this.#deps.db, tenant)),
        },
        response: engineInternalRoutes.bootstrap.response,
        timeoutMs: 30_000,
        ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}),
      });
      // O link de ativação é uma credencial: fica cifrado no output do passo.
      return {
        owner_user_id: response.owner_user_id,
        already_bootstrapped: response.already_bootstrapped,
        activation_url_enc: this.#deps.secretBox.encrypt(response.activation_url),
      };
    },

    event_subscription: async ({ tenant }) => {
      const silo = await this.#silo(tenant.id);
      await this.#deps.aws.ensureEventSubscription(tenant.slug, `${silo.publicUrl ?? ''}/webhooks/ses-events`);
      return { fake: this.#deps.aws.fake };
    },

    welcome_email: async ({ tenant, outputs }) => {
      const encrypted = outputs.bootstrap?.['activation_url_enc'];
      if (typeof encrypted !== 'string') throw new StepError('link de ativação ausente (refaça o bootstrap)');
      const silo = await this.#silo(tenant.id);
      await this.#deps.mailer.send(
        welcomeEmail({
          to: tenant.contactEmail,
          name: tenant.contactName,
          company: tenant.displayName,
          activationUrl: this.#deps.secretBox.decrypt(encrypted),
          consoleUrl: silo.publicUrl ?? '',
        }),
      );
      return { to: tenant.contactEmail };
    },

    activate: async ({ tenant }) => {
      if (tenant.status !== 'provisioning') return { skipped: `cliente já está em "${tenant.status}"` };
      await this.#deps.tenants.transition(system, tenant.id, 'active', 'Provisionamento concluído');
      return { activated: true };
    },
  };
}
