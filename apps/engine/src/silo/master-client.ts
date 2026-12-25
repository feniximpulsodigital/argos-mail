/**
 * Chamadas do engine ao master pela API interna assinada (ADR-0005): uso diário, resumo de cobrança,
 * domínios de envio (o master tem as credenciais da AWS) e emails de sistema.
 */
import {
  callInternal,
  masterInternalRoutes,
  okResponseSchema,
  type BillingSummary,
  type DailyUsage,
  type SendingDomainResponse,
  type SendingDomainStatus,
} from '@argos/shared/internal-api';

export interface MasterLink {
  masterUrl: string;
  secret: string;
  tenantId: string;
}

export class MasterClient {
  readonly #link: MasterLink;
  readonly #fetch: typeof fetch | undefined;

  constructor(link: MasterLink, fetchImpl?: typeof fetch) {
    this.#link = link;
    this.#fetch = fetchImpl;
  }

  async reportUsage(usage: DailyUsage): Promise<void> {
    await callInternal({
      baseUrl: this.#link.masterUrl,
      secret: this.#link.secret,
      method: masterInternalRoutes.usageReport.method,
      path: masterInternalRoutes.usageReport.path,
      body: { tenant_id: this.#link.tenantId, usage },
      response: okResponseSchema,
      timeoutMs: 15_000,
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    });
  }

  billingSummary(): Promise<BillingSummary> {
    return callInternal({
      baseUrl: this.#link.masterUrl,
      secret: this.#link.secret,
      method: masterInternalRoutes.billingSummary.method,
      path: masterInternalRoutes.billingSummary.path,
      body: { tenant_id: this.#link.tenantId },
      response: masterInternalRoutes.billingSummary.response,
      timeoutMs: 10_000,
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    });
  }

  #domainCall<R>(route: 'createSendingDomain' | 'sendingDomainStatus' | 'removeSendingDomain', domain: string) {
    const spec = masterInternalRoutes[route];
    return callInternal({
      baseUrl: this.#link.masterUrl,
      secret: this.#link.secret,
      method: spec.method,
      path: spec.path,
      body: { tenant_id: this.#link.tenantId, domain },
      response: spec.response,
      timeoutMs: 30_000,
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    }) as Promise<R>;
  }

  createSendingDomain(domain: string): Promise<SendingDomainResponse> {
    return this.#domainCall('createSendingDomain', domain);
  }

  sendingDomainStatus(domain: string): Promise<SendingDomainStatus> {
    return this.#domainCall('sendingDomainStatus', domain);
  }

  async removeSendingDomain(domain: string): Promise<void> {
    await this.#domainCall('removeSendingDomain', domain);
  }

  /** Domínio próprio do console: o master liga no orquestrador (nulo = desligar). */
  async setConsoleDomain(domain: string | null): Promise<void> {
    const spec = masterInternalRoutes.consoleDomain;
    await callInternal({
      baseUrl: this.#link.masterUrl,
      secret: this.#link.secret,
      method: spec.method,
      path: spec.path,
      body: { tenant_id: this.#link.tenantId, domain },
      response: spec.response,
      timeoutMs: 60_000,
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    });
  }

  async sendSystemEmail(email: { to: string; subject: string; text: string; html: string }): Promise<void> {
    await callInternal({
      baseUrl: this.#link.masterUrl,
      secret: this.#link.secret,
      method: masterInternalRoutes.systemEmail.method,
      path: masterInternalRoutes.systemEmail.path,
      body: { tenant_id: this.#link.tenantId, ...email },
      response: okResponseSchema,
      timeoutMs: 15_000,
      ...(this.#fetch ? { fetch: this.#fetch } : {}),
    });
  }
}
