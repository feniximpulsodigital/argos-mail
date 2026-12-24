/**
 * Configuração da plataforma (linha única): conexão com o Asaas (chave cifrada), dados fiscais da
 * NFS-e, regras da régua e custos para a margem. Em desenvolvimento o Asaas é **sempre** sandbox
 * (CLAUDE.md, regra 7).
 */
import type { Clock } from '@argos/shared/dates';
import { generateToken, problems, type SecretBox } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { AsaasClient, WEBHOOK_EVENTS, type AsaasEnvironment } from '../asaas/client.ts';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import {
  DEFAULT_BILLING_SETTINGS,
  DEFAULT_COST_SETTINGS,
  platformSettings,
  type BillingSettings,
  type CostSettings,
  type FiscalSettings,
} from '../db/schema.ts';

export type SettingsRow = typeof platformSettings.$inferSelect;

export interface SettingsConfig {
  /** `production` só é aceito com NODE_ENV=production. */
  allowProduction: boolean;
  /** URL pública do master (o Asaas entrega os webhooks em `<url>/webhooks/asaas`). */
  masterPublicUrl: string;
  /** Email que o Asaas avisa se a fila do webhook for interrompida. */
  webhookEmail: string;
  userAgent: string;
  /** Sobrescreve a base da API (Asaas fake local em dev/E2E). */
  asaasBaseUrl?: string | undefined;
  fetch?: typeof fetch;
}

const bp = z.int().min(0).max(10_000);

export const fiscalSettingsSchema = z
  .object({
    municipal_service_id: z.string().trim().max(50).nullable().default(null),
    municipal_service_code: z.string().trim().max(50).nullable().default(null),
    municipal_service_name: z.string().trim().min(1).max(300),
    service_description: z.string().trim().min(1).max(1000),
    observations: z.string().trim().max(1000).default(''),
    iss_bp: bp,
    retain_iss: z.boolean().default(false),
    pis_bp: bp.default(0),
    cofins_bp: bp.default(0),
    csll_bp: bp.default(0),
    inss_bp: bp.default(0),
    ir_bp: bp.default(0),
  })
  .refine((v) => v.municipal_service_id !== null || v.municipal_service_code !== null, {
    error: 'Informe o id do serviço municipal ou o código do serviço.',
    path: ['municipal_service_id'],
  });

export const billingSettingsSchema = z.object({
  stop_engine_after_days: z.int().min(0).max(365),
  min_charge_cents: z.int().min(0).max(100_000),
  upgrade_due_days: z.int().min(1).max(30),
  manual_first_due_days: z.int().min(0).max(30),
  courtesy_default_end_action: z.enum(['convert', 'suspend']),
});

export const costSettingsSchema = z.object({
  send_cost_usd_micros_per_thousand: z.int().min(0).max(100_000_000),
  usd_brl_cents: z.int().min(1).max(100_000),
  infra_cost_cents_per_silo: z.int().min(0).max(10_000_000),
  payment_fee_bp: bp,
  payment_fee_fixed_cents: z.int().min(0).max(100_000),
  tax_bp: bp,
});

export const asaasConnectionSchema = z.object({
  environment: z.enum(['sandbox', 'production']),
  /** Omitido = mantém a chave atual. */
  api_key: z.string().trim().min(10).max(500).optional(),
});

export class SettingsService {
  readonly #db: Database;
  readonly #secretBox: SecretBox;
  readonly #clock: Clock;
  readonly #config: SettingsConfig;

  constructor(db: Database, secretBox: SecretBox, clock: Clock, config: SettingsConfig) {
    this.#db = db;
    this.#secretBox = secretBox;
    this.#clock = clock;
    this.#config = config;
  }

  async get(): Promise<SettingsRow> {
    const row = await this.#db.query.platformSettings.findFirst({ where: eq(platformSettings.id, 1) });
    if (row) return row;
    // A migration cria a linha; isto só cobre bancos antigos de teste.
    const [created] = await this.#db.insert(platformSettings).values({ id: 1 }).onConflictDoNothing().returning();
    return created ?? (await this.get());
  }

  async billing(): Promise<BillingSettings> {
    return { ...DEFAULT_BILLING_SETTINGS, ...(await this.get()).billing };
  }

  async costs(): Promise<CostSettings> {
    return { ...DEFAULT_COST_SETTINGS, ...(await this.get()).costs };
  }

  async fiscal(): Promise<FiscalSettings | null> {
    return (await this.get()).fiscal;
  }

  /** Visão para o painel: nunca devolve a chave nem o token. */
  async view() {
    const row = await this.get();
    return {
      asaas: {
        environment: row.asaasEnvironment,
        has_api_key: row.asaasApiKeyEnc !== null,
        webhook_id: row.asaasWebhookId,
        webhook_url: this.webhookUrl(),
        production_allowed: this.#config.allowProduction,
      },
      fiscal: row.fiscal,
      billing: { ...DEFAULT_BILLING_SETTINGS, ...row.billing },
      costs: { ...DEFAULT_COST_SETTINGS, ...row.costs },
      updated_at: row.updatedAt.toISOString(),
    };
  }

  webhookUrl(): string {
    return `${this.#config.masterPublicUrl.replace(/\/$/, '')}/webhooks/asaas`;
  }

  async updateAsaas(actor: Actor, input: z.infer<typeof asaasConnectionSchema>): Promise<void> {
    await requirePermission(this.#db, actor, 'settings.write', { action: 'settings.asaas' });
    if (input.environment === 'production' && !this.#config.allowProduction) {
      throw problems.unprocessable('Fora de produção o Asaas é sempre sandbox.', [
        { path: 'environment', message: 'use sandbox em desenvolvimento' },
      ]);
    }
    if (input.api_key && !this.#config.asaasBaseUrl) {
      const prefix = input.environment === 'production' ? '$aact_prod_' : '$aact_hmlg_';
      if (!input.api_key.startsWith(prefix)) {
        throw problems.unprocessable(`A chave de ${input.environment} começa com ${prefix}.`, [
          { path: 'api_key', message: `esperado ${prefix}…` },
        ]);
      }
    }
    await this.#db
      .update(platformSettings)
      .set({
        asaasEnvironment: input.environment,
        ...(input.api_key ? { asaasApiKeyEnc: this.#secretBox.encrypt(input.api_key) } : {}),
        updatedAt: this.#clock.now(),
      })
      .where(eq(platformSettings.id, 1));
    // Nunca grava a chave no audit log, só que ela mudou.
    await recordAudit(this.#db, actor, {
      action: 'settings.asaas',
      details: { environment: input.environment, api_key_changed: input.api_key !== undefined },
    });
  }

  async updateFiscal(actor: Actor, input: z.infer<typeof fiscalSettingsSchema>): Promise<void> {
    await this.#update(actor, 'settings.fiscal', { fiscal: input });
  }

  async updateBilling(actor: Actor, input: BillingSettings): Promise<void> {
    await this.#update(actor, 'settings.billing', { billing: input });
  }

  async updateCosts(actor: Actor, input: CostSettings): Promise<void> {
    await this.#update(actor, 'settings.costs', { costs: input });
  }

  async #update(actor: Actor, action: string, values: Partial<typeof platformSettings.$inferInsert>): Promise<void> {
    await requirePermission(this.#db, actor, 'settings.write', { action });
    await this.#db
      .update(platformSettings)
      .set({ ...values, updatedAt: this.#clock.now() })
      .where(eq(platformSettings.id, 1));
    await recordAudit(this.#db, actor, { action, details: values });
  }

  /** Cliente do Asaas com a chave guardada; 409 se ainda não foi configurado. */
  async asaas(): Promise<AsaasClient> {
    const row = await this.get();
    if (!row.asaasApiKeyEnc) {
      throw problems.conflict('Configure a chave do Asaas em Configurações → Asaas antes de cobrar.');
    }
    return this.#client(row.asaasEnvironment, this.#secretBox.decrypt(row.asaasApiKeyEnc));
  }

  async asaasConfigured(): Promise<boolean> {
    return (await this.get()).asaasApiKeyEnc !== null;
  }

  #client(environment: AsaasEnvironment, apiKey: string): AsaasClient {
    return new AsaasClient({
      environment,
      apiKey,
      userAgent: this.#config.userAgent,
      ...(this.#config.asaasBaseUrl ? { baseUrl: this.#config.asaasBaseUrl } : {}),
      ...(this.#config.fetch ? { fetch: this.#config.fetch } : {}),
    });
  }

  /** Token esperado no `asaas-access-token` (nulo = webhook ainda não conectado). */
  async webhookToken(): Promise<string | null> {
    const row = await this.get();
    return row.asaasWebhookTokenEnc ? this.#secretBox.decrypt(row.asaasWebhookTokenEnc) : null;
  }

  /**
   * Cria (ou recria) o webhook no Asaas apontando para o master, com um token novo de 48 caracteres.
   * O token só existe na resposta de criação, então fica guardado cifrado aqui.
   */
  async connectWebhook(actor: Actor): Promise<{ webhook_id: string; url: string }> {
    await requirePermission(this.#db, actor, 'settings.write', { action: 'settings.asaas_webhook' });
    const client = await this.asaas();
    const token = generateToken(36);
    const url = this.webhookUrl();
    const existing = (await client.listWebhooks()).find((webhook) => webhook.url === url);
    const webhook = existing
      ? await client.updateWebhook(existing.id, { authToken: token, interrupted: false })
      : await client.createWebhook({
          name: 'Argos Mail — master',
          url,
          email: this.#config.webhookEmail,
          authToken: token,
          events: WEBHOOK_EVENTS,
        });
    await this.#db
      .update(platformSettings)
      .set({
        asaasWebhookId: webhook.id,
        asaasWebhookTokenEnc: this.#secretBox.encrypt(token),
        updatedAt: this.#clock.now(),
      })
      .where(eq(platformSettings.id, 1));
    await recordAudit(this.#db, actor, { action: 'settings.asaas_webhook', details: { webhook_id: webhook.id, url } });
    return { webhook_id: webhook.id, url };
  }

  /** Reativa a fila interrompida (`PUT /webhooks/{id}` com `interrupted: false`). */
  async reactivateWebhook(actor: Actor): Promise<void> {
    await requirePermission(this.#db, actor, 'settings.write', { action: 'settings.asaas_webhook_reactivate' });
    const row = await this.get();
    if (!row.asaasWebhookId) throw problems.conflict('O webhook ainda não foi conectado.');
    await (await this.asaas()).updateWebhook(row.asaasWebhookId, { interrupted: false });
    await recordAudit(this.#db, actor, { action: 'settings.asaas_webhook_reactivate', details: {} });
  }
}
