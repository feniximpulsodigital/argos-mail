/**
 * Ciclo de vida do tenant (seção 3.2):
 * `pending_payment → provisioning → active → suspended → canceled → deleted`.
 * Só as transições abaixo existem; qualquer outra é recusada. Toda transição é registrada com
 * autor e motivo pelo TenantsService.
 */
export const TENANT_STATUSES = [
  'pending_payment',
  'provisioning',
  'active',
  'suspended',
  'canceled',
  'deleted',
] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export const TENANT_TRANSITIONS = {
  /** Pagamento confirmado (ou ação manual) inicia o provisionamento; carrinho abandonado é cancelado. */
  pending_payment: ['provisioning', 'canceled'],
  /** Provisionamento concluído ativa; desistência cancela. */
  provisioning: ['active', 'canceled'],
  active: ['suspended', 'canceled'],
  /** Pagamento regularizado (ou reativação manual) volta a ativo. */
  suspended: ['active', 'canceled'],
  /** Reativação manual pelo dono, ou exclusão definitiva (desprovisionamento). */
  canceled: ['active', 'deleted'],
  deleted: [],
} as const satisfies Record<TenantStatus, readonly TenantStatus[]>;

export function canTransition(from: TenantStatus, to: TenantStatus): boolean {
  return (TENANT_TRANSITIONS[from] as readonly TenantStatus[]).includes(to);
}

export function allowedTransitions(from: TenantStatus): readonly TenantStatus[] {
  return TENANT_TRANSITIONS[from];
}

export class InvalidTransitionError extends Error {
  override readonly name = 'InvalidTransitionError';
  readonly from: TenantStatus;
  readonly to: TenantStatus;

  constructor(from: TenantStatus, to: TenantStatus) {
    super(`Transição inválida: ${from} → ${to}`);
    this.from = from;
    this.to = to;
  }
}

export function assertTransition(from: TenantStatus, to: TenantStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}
