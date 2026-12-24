/**
 * Cliente HTTP da API v3 do Asaas (docs/integracoes/asaas.md). Só os recursos que o Argos Mail usa.
 * Respostas validadas com Zod (campos desconhecidos são ignorados). Valores em reais da API viram
 * centavos inteiros aqui e em nenhum outro lugar.
 */
import { centsToDecimalString, type Cents } from '@argos/shared/money';
import { z } from 'zod';

export const ASAAS_BASE_URLS = {
  sandbox: 'https://api-sandbox.asaas.com/v3',
  production: 'https://api.asaas.com/v3',
} as const;
export type AsaasEnvironment = keyof typeof ASAAS_BASE_URLS;

/** Reais (número da API) → centavos. A API usa no máximo 2 casas. */
export function fromAsaasValue(value: number): Cents {
  return Math.round(value * 100);
}

export function toAsaasValue(cents: Cents): number {
  return Number(centsToDecimalString(cents));
}

export class AsaasError extends Error {
  override readonly name = 'AsaasError';
  readonly status: number;
  readonly errors: readonly { code?: string | undefined; description?: string | undefined }[];

  constructor(status: number, operation: string, errors: AsaasError['errors']) {
    const detail = errors
      .map((e) => e.description ?? e.code)
      .filter(Boolean)
      .join('; ');
    super(`Asaas ${operation}: HTTP ${String(status)}${detail ? ` — ${detail}` : ''}`);
    this.status = status;
    this.errors = errors;
  }
}

const errorBody = z.object({
  errors: z.array(z.object({ code: z.string().optional(), description: z.string().optional() })).default([]),
});

// ---------------------------------------------------------------------------------------------
// Objetos da API (só os campos usados)

export const PAYMENT_STATUSES = [
  'PENDING',
  'RECEIVED',
  'CONFIRMED',
  'OVERDUE',
  'REFUNDED',
  'RECEIVED_IN_CASH',
  'REFUND_REQUESTED',
  'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE',
  'AWAITING_CHARGEBACK_REVERSAL',
  'DUNNING_REQUESTED',
  'DUNNING_RECEIVED',
  'AWAITING_RISK_ANALYSIS',
] as const;
/** Status do Asaas; aceitamos valores novos sem quebrar (string). */
export type AsaasPaymentStatus = (typeof PAYMENT_STATUSES)[number] | (string & {});

export const PAID_STATUSES: ReadonlySet<string> = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH']);

export const asaasCustomerSchema = z.object({
  id: z.string(),
  name: z.string(),
  cpfCnpj: z.string().nullish(),
  externalReference: z.string().nullish(),
  deleted: z.boolean().optional(),
});
export type AsaasCustomer = z.infer<typeof asaasCustomerSchema>;

export const asaasPaymentSchema = z.object({
  id: z.string(),
  customer: z.string(),
  subscription: z.string().nullish(),
  value: z.number(),
  status: z.string(),
  dueDate: z.string(),
  billingType: z.string().optional(),
  description: z.string().nullish(),
  externalReference: z.string().nullish(),
  invoiceUrl: z.string().nullish(),
  bankSlipUrl: z.string().nullish(),
  paymentDate: z.string().nullish(),
  clientPaymentDate: z.string().nullish(),
  deleted: z.boolean().optional(),
});
export type AsaasPayment = z.infer<typeof asaasPaymentSchema>;

export const asaasSubscriptionSchema = z.object({
  id: z.string(),
  customer: z.string(),
  value: z.number(),
  cycle: z.string(),
  nextDueDate: z.string(),
  status: z.string(),
  externalReference: z.string().nullish(),
  deleted: z.boolean().optional(),
});
export type AsaasSubscription = z.infer<typeof asaasSubscriptionSchema>;

export const asaasInvoiceSchema = z.object({
  id: z.string(),
  payment: z.string().nullish(),
  status: z.string(),
  value: z.number().optional(),
  number: z.string().nullish(),
  pdfUrl: z.string().nullish(),
  xmlUrl: z.string().nullish(),
  statusDescription: z.string().nullish(),
  externalReference: z.string().nullish(),
});
export type AsaasInvoice = z.infer<typeof asaasInvoiceSchema>;

export const asaasWebhookSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  url: z.string(),
  enabled: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  penalizedRequestsCount: z.number().nullish(),
});
export type AsaasWebhook = z.infer<typeof asaasWebhookSchema>;

const pixQrCodeSchema = z.object({
  encodedImage: z.string(),
  payload: z.string(),
  expirationDate: z.string().nullish(),
});
export type AsaasPixQrCode = z.infer<typeof pixQrCodeSchema>;

const municipalServiceSchema = z.object({ id: z.string(), description: z.string(), issTax: z.number().nullish() });
export type AsaasMunicipalService = z.infer<typeof municipalServiceSchema>;

const listOf = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), hasMore: z.boolean().default(false), totalCount: z.number().optional() });

const deletedSchema = z.object({ deleted: z.boolean(), id: z.string() });

// ---------------------------------------------------------------------------------------------
// Corpos de requisição

export interface CustomerInput {
  name: string;
  cpfCnpj: string;
  email: string;
  mobilePhone?: string | undefined;
  postalCode: string;
  address: string;
  addressNumber: string;
  complement?: string | undefined;
  province: string;
  externalReference: string;
  municipalInscription?: string | undefined;
  notificationDisabled: boolean;
  company?: string | undefined;
}

export type AsaasCycle = 'MONTHLY' | 'YEARLY';

export interface SubscriptionInput {
  customer: string;
  valueCents: Cents;
  nextDueDate: string;
  cycle: AsaasCycle;
  description: string;
  externalReference: string;
  successUrl?: string | undefined;
}

export interface SubscriptionUpdate {
  valueCents?: Cents;
  cycle?: AsaasCycle;
  nextDueDate?: string;
  description?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  updatePendingPayments?: boolean;
}

export interface PaymentInput {
  customer: string;
  valueCents: Cents;
  dueDate: string;
  description: string;
  externalReference: string;
}

export interface InvoiceTaxes {
  retainIss: boolean;
  /** Alíquota em % (ex.: 2.5). */
  iss: number;
  pis: number;
  cofins: number;
  csll: number;
  inss: number;
  ir: number;
}

export interface MunicipalService {
  municipalServiceId?: string | undefined;
  municipalServiceCode?: string | undefined;
  municipalServiceName: string;
}

export interface InvoiceSettingsInput extends MunicipalService {
  observations: string;
  taxes: InvoiceTaxes;
}

export interface InvoiceInput extends MunicipalService {
  payment: string;
  serviceDescription: string;
  observations: string;
  valueCents: Cents;
  effectiveDate: string;
  externalReference: string;
  taxes: InvoiceTaxes;
}

export interface WebhookInput {
  name: string;
  url: string;
  email: string;
  authToken: string;
  events: readonly string[];
}

// ---------------------------------------------------------------------------------------------

export interface AsaasClientOptions {
  environment: AsaasEnvironment;
  apiKey: string;
  userAgent: string;
  /** Sobrescreve a base (testes e fake local). */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** O que os serviços de cobrança usam do Asaas (o fake dos testes implementa o mesmo HTTP). */
export class AsaasClient {
  readonly #base: string;
  readonly #apiKey: string;
  readonly #userAgent: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: AsaasClientOptions) {
    this.#base = (options.baseUrl ?? ASAAS_BASE_URLS[options.environment]).replace(/\/$/, '');
    this.#apiKey = options.apiKey;
    this.#userAgent = options.userAgent;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
  }

  async #request<T extends z.ZodType>(
    operation: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    schema: T,
    body?: unknown,
  ): Promise<z.infer<T>> {
    const response = await this.#fetch(`${this.#base}${path}`, {
      method,
      headers: {
        access_token: this.#apiKey,
        'User-Agent': this.#userAgent,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : {};
    if (!response.ok) {
      const parsed = errorBody.safeParse(json);
      throw new AsaasError(response.status, operation, parsed.success ? parsed.data.errors : []);
    }
    return schema.parse(json);
  }

  // Clientes

  async findCustomers(filter: { externalReference?: string; cpfCnpj?: string }): Promise<AsaasCustomer[]> {
    const query = new URLSearchParams({ limit: '10' });
    if (filter.externalReference) query.set('externalReference', filter.externalReference);
    if (filter.cpfCnpj) query.set('cpfCnpj', filter.cpfCnpj);
    const list = await this.#request(
      'listar clientes',
      'GET',
      `/customers?${query.toString()}`,
      listOf(asaasCustomerSchema),
    );
    return list.data.filter((customer) => customer.deleted !== true);
  }

  createCustomer(input: CustomerInput): Promise<AsaasCustomer> {
    return this.#request('criar cliente', 'POST', '/customers', asaasCustomerSchema, input);
  }

  // Assinaturas

  createSubscription(input: SubscriptionInput): Promise<AsaasSubscription> {
    return this.#request('criar assinatura', 'POST', '/subscriptions', asaasSubscriptionSchema, {
      customer: input.customer,
      billingType: 'UNDEFINED',
      value: toAsaasValue(input.valueCents),
      nextDueDate: input.nextDueDate,
      cycle: input.cycle,
      description: input.description,
      externalReference: input.externalReference,
      ...(input.successUrl ? { callback: { successUrl: input.successUrl, autoRedirect: true } } : {}),
    });
  }

  getSubscription(id: string): Promise<AsaasSubscription> {
    return this.#request(
      'consultar assinatura',
      'GET',
      `/subscriptions/${encodeURIComponent(id)}`,
      asaasSubscriptionSchema,
    );
  }

  updateSubscription(id: string, update: SubscriptionUpdate): Promise<AsaasSubscription> {
    return this.#request(
      'alterar assinatura',
      'PUT',
      `/subscriptions/${encodeURIComponent(id)}`,
      asaasSubscriptionSchema,
      {
        ...(update.valueCents !== undefined && { value: toAsaasValue(update.valueCents) }),
        ...(update.cycle && { cycle: update.cycle }),
        ...(update.nextDueDate && { nextDueDate: update.nextDueDate }),
        ...(update.description && { description: update.description }),
        ...(update.status && { status: update.status }),
        ...(update.updatePendingPayments !== undefined && { updatePendingPayments: update.updatePendingPayments }),
      },
    );
  }

  deleteSubscription(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.#request('cancelar assinatura', 'DELETE', `/subscriptions/${encodeURIComponent(id)}`, deletedSchema);
  }

  async listSubscriptionPayments(id: string): Promise<AsaasPayment[]> {
    const list = await this.#request(
      'listar cobranças da assinatura',
      'GET',
      `/subscriptions/${encodeURIComponent(id)}/payments?limit=100`,
      listOf(asaasPaymentSchema),
    );
    return list.data;
  }

  async setSubscriptionInvoiceSettings(
    id: string,
    input: InvoiceSettingsInput,
    mode: 'create' | 'update',
  ): Promise<void> {
    await this.#request(
      'configurar NFS-e da assinatura',
      mode === 'create' ? 'POST' : 'PUT',
      `/subscriptions/${encodeURIComponent(id)}/invoiceSettings`,
      z.unknown(),
      {
        ...municipalService(input),
        updatePayment: false,
        deductions: 0,
        effectiveDatePeriod: 'ON_PAYMENT_CONFIRMATION',
        observations: input.observations,
        taxes: input.taxes,
      },
    );
  }

  // Cobranças

  createPayment(input: PaymentInput): Promise<AsaasPayment> {
    return this.#request('criar cobrança', 'POST', '/payments', asaasPaymentSchema, {
      customer: input.customer,
      billingType: 'UNDEFINED',
      value: toAsaasValue(input.valueCents),
      dueDate: input.dueDate,
      description: input.description,
      externalReference: input.externalReference,
    });
  }

  getPayment(id: string): Promise<AsaasPayment> {
    return this.#request('consultar cobrança', 'GET', `/payments/${encodeURIComponent(id)}`, asaasPaymentSchema);
  }

  /** O `PUT` exige `billingType`, `value` e `dueDate`. */
  updatePayment(
    id: string,
    input: { valueCents: Cents; dueDate: string; description?: string },
  ): Promise<AsaasPayment> {
    return this.#request('alterar cobrança', 'PUT', `/payments/${encodeURIComponent(id)}`, asaasPaymentSchema, {
      billingType: 'UNDEFINED',
      value: toAsaasValue(input.valueCents),
      dueDate: input.dueDate,
      ...(input.description && { description: input.description }),
    });
  }

  deletePayment(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.#request('excluir cobrança', 'DELETE', `/payments/${encodeURIComponent(id)}`, deletedSchema);
  }

  async listPayments(filter: { customer: string; status?: string; dueDateFrom?: string }): Promise<AsaasPayment[]> {
    const all: AsaasPayment[] = [];
    for (let offset = 0; ; offset += 100) {
      const query = new URLSearchParams({ customer: filter.customer, limit: '100', offset: String(offset) });
      if (filter.status) query.set('status', filter.status);
      if (filter.dueDateFrom) query.set('dueDate[ge]', filter.dueDateFrom);
      const page = await this.#request(
        'listar cobranças',
        'GET',
        `/payments?${query.toString()}`,
        listOf(asaasPaymentSchema),
      );
      all.push(...page.data);
      if (!page.hasMore || page.data.length === 0) return all;
    }
  }

  getPixQrCode(paymentId: string): Promise<AsaasPixQrCode> {
    return this.#request('QR Code PIX', 'GET', `/payments/${encodeURIComponent(paymentId)}/pixQrCode`, pixQrCodeSchema);
  }

  // NFS-e

  createInvoice(input: InvoiceInput): Promise<AsaasInvoice> {
    return this.#request('agendar NFS-e', 'POST', '/invoices', asaasInvoiceSchema, {
      payment: input.payment,
      serviceDescription: input.serviceDescription,
      observations: input.observations,
      value: toAsaasValue(input.valueCents),
      deductions: 0,
      effectiveDate: input.effectiveDate,
      externalReference: input.externalReference,
      ...municipalService(input),
      taxes: input.taxes,
    });
  }

  async listMunicipalServices(description: string): Promise<AsaasMunicipalService[]> {
    const query = new URLSearchParams({ description, limit: '100' });
    const list = await this.#request(
      'listar serviços municipais',
      'GET',
      `/fiscalInfo/services?${query.toString()}`,
      listOf(municipalServiceSchema),
    );
    return list.data;
  }

  // Webhooks

  createWebhook(input: WebhookInput): Promise<AsaasWebhook> {
    return this.#request('criar webhook', 'POST', '/webhooks', asaasWebhookSchema, {
      name: input.name,
      url: input.url,
      email: input.email,
      authToken: input.authToken,
      events: input.events,
      enabled: true,
      interrupted: false,
      sendType: 'SEQUENTIALLY',
      apiVersion: 3,
    });
  }

  async listWebhooks(): Promise<AsaasWebhook[]> {
    const list = await this.#request('listar webhooks', 'GET', '/webhooks?limit=100', listOf(asaasWebhookSchema));
    return list.data;
  }

  updateWebhook(
    id: string,
    update: { interrupted?: boolean; url?: string; authToken?: string },
  ): Promise<AsaasWebhook> {
    return this.#request('alterar webhook', 'PUT', `/webhooks/${encodeURIComponent(id)}`, asaasWebhookSchema, update);
  }
}

function municipalService(input: MunicipalService) {
  return {
    municipalServiceName: input.municipalServiceName,
    ...(input.municipalServiceId ? { municipalServiceId: input.municipalServiceId } : {}),
    ...(input.municipalServiceCode ? { municipalServiceCode: input.municipalServiceCode } : {}),
  };
}

/** Eventos assinados no webhook do master (docs/integracoes/asaas.md). */
export const WEBHOOK_EVENTS = [
  'PAYMENT_CREATED',
  'PAYMENT_UPDATED',
  'PAYMENT_CONFIRMED',
  'PAYMENT_RECEIVED',
  'PAYMENT_OVERDUE',
  'PAYMENT_DELETED',
  'PAYMENT_RESTORED',
  'PAYMENT_REFUNDED',
  'PAYMENT_PARTIALLY_REFUNDED',
  'PAYMENT_CHARGEBACK_REQUESTED',
  'PAYMENT_CHARGEBACK_DISPUTE',
  'SUBSCRIPTION_INACTIVATED',
  'SUBSCRIPTION_DELETED',
  'INVOICE_CREATED',
  'INVOICE_UPDATED',
  'INVOICE_SYNCHRONIZED',
  'INVOICE_AUTHORIZED',
  'INVOICE_CANCELED',
  'INVOICE_ERROR',
] as const;

/** Corpo do webhook (só o envelope; o objeto é validado por quem o processa). */
export const webhookEnvelopeSchema = z.object({
  id: z.string().min(1).max(200),
  event: z.string().min(1).max(100),
  dateCreated: z.string().optional(),
  payment: asaasPaymentSchema.optional(),
  subscription: asaasSubscriptionSchema.partial({ value: true, cycle: true, nextDueDate: true }).optional(),
  invoice: asaasInvoiceSchema.optional(),
});
export type WebhookEnvelope = z.infer<typeof webhookEnvelopeSchema>;
