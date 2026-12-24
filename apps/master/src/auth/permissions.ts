/**
 * Papéis do master e o que cada um pode fazer (seção 3.1). `suporte` é somente leitura, mais a
 * impersonação auditada; `financeiro` ganha as ações de cobrança na Fase 3.
 */
export const USER_ROLES = ['owner', 'financeiro', 'suporte'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PERMISSIONS = {
  'plans.write': ['owner'],
  'tenants.write': ['owner'],
  'tenants.status': ['owner'],
  'servers.write': ['owner'],
  'provisioning.run': ['owner'],
  'alerts.resolve': ['owner', 'suporte'],
  'users.manage': ['owner'],
  'support.impersonate': ['owner', 'suporte'],
  'announcements.write': ['owner', 'suporte'],
  'billing.write': ['owner', 'financeiro'],
  'finance.read': ['owner', 'financeiro'],
  'settings.write': ['owner'],
  'sending.manage': ['owner', 'suporte'],
} as const satisfies Record<string, readonly UserRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function roleAllows(role: UserRole, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly UserRole[]).includes(role);
}

/** Quem executa uma ação: um usuário do master ou o próprio sistema (jobs, webhooks). */
export type Actor =
  | { kind: 'user'; userId: string; label: string; role: UserRole; ip: string | null }
  | { kind: 'system'; label: string };

export const systemActor = (label = 'sistema'): Actor => ({ kind: 'system', label });

export function actorUserId(actor: Actor): string | null {
  return actor.kind === 'user' ? actor.userId : null;
}
