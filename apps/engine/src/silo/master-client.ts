/** Chamadas do engine ao master pela API interna assinada (ADR-0005): uso diário e resumo de cobrança. */
import {
  callInternal,
  masterInternalRoutes,
  okResponseSchema,
  type BillingSummary,
  type DailyUsage,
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
}
