import { createApiClient } from '@argos/ui';
import { QueryClient } from '@tanstack/react-query';

export const api = createApiClient({ csrfHeader: 'x-argos-csrf' });

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 10_000 } },
});

// ---------------------------------------------------------------------------------------------
// Tipos das respostas da API do painel (snake_case, como a API)

export type Role = 'owner' | 'financeiro' | 'suporte';
export type TenantStatus = 'pending_payment' | 'provisioning' | 'active' | 'suspended' | 'canceled' | 'deleted';
export type BillingMode = 'standard' | 'custom_price' | 'discount' | 'courtesy';

export interface SessionInfo {
  stage: 'pending_2fa' | 'active';
  totp_enabled: boolean;
  csrf_token: string;
  user: { id: string; email: string; name: string; role: Role };
}

export interface PlanLimits {
  contacts: number | null;
  emails_per_month: number | null;
  workspaces: number | null;
  members: number | null;
  active_automations: number | null;
  sending_domains: number | null;
  webhook_endpoints: number | null;
  message_retention_days: number;
  file_storage_mb: number | null;
}

export interface PlanFeatures {
  ab_testing: boolean;
  custom_console_domain: boolean;
  white_label: boolean;
  priority_support: boolean;
  powered_by_badge: boolean;
  ai_enabled: boolean;
}

export interface Plan {
  id: string;
  slug: string;
  name: string;
  description: string;
  benefits: string[];
  visibility: 'public' | 'private';
  highlighted: boolean;
  trial_days: number;
  status: 'active' | 'archived';
  limits: PlanLimits;
  features: PlanFeatures;
  overage: { enabled: boolean; per_thousand_emails_cents: number; per_thousand_contacts_cents: number };
  resources: { engine: { cpu: number; memory_mb: number }; database: { cpu: number; memory_mb: number } };
  sending_rate_per_second: number;
  price: { id: string; version: number; monthly_cents: number; yearly_cents: number; created_at: string };
  active_tenants: number;
}

export interface Tenant {
  id: string;
  slug: string;
  legal_name: string;
  display_name: string;
  document_type: 'cpf' | 'cnpj';
  document: string;
  municipal_registration: string | null;
  address: {
    postal_code: string;
    street: string;
    number: string;
    complement: string | null;
    district: string;
    city: string;
    state: string;
  };
  contact_name: string;
  contact_email: string;
  billing_email: string;
  phone: string | null;
  custom_domain: string | null;
  plan_id: string;
  plan_name?: string;
  billing_cycle: 'monthly' | 'yearly';
  billing: {
    mode: BillingMode;
    custom_price_cents: number | null;
    discount: { kind: 'percent' | 'fixed'; value: number; months: number | null } | null;
    courtesy_ends_at: string | null;
    courtesy_end_action: 'convert' | 'suspend' | null;
  };
  status: TenantStatus;
  allowed_transitions: TenantStatus[];
  created_at: string;
}

export interface TenantDetail extends Tenant {
  plan: { id: string; name: string; slug: string };
  silo: {
    project_name: string;
    public_url: string | null;
    engine_image: string;
    engine_version: string | null;
    last_health_ok: boolean | null;
    last_health_at: string | null;
    last_heartbeat_at: string | null;
  } | null;
  events: {
    id: string;
    kind: string;
    from_status: TenantStatus | null;
    to_status: TenantStatus | null;
    actor: string;
    reason: string;
    created_at: string;
  }[];
}

export interface Run {
  id: string;
  tenant_id: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface RunDetail extends Run {
  steps: { step: string; status: Run['status']; attempts: number; error: string | null; finished_at: string | null }[];
}

export interface Server {
  id: string;
  name: string;
  kind: 'easypanel' | 'docker_local';
  api_url: string | null;
  status: 'active' | 'draining' | 'disabled';
  max_memory_pct: number;
  max_disk_pct: number;
  max_silos: number | null;
  last_capacity: { memoryUsedPct: number | null; diskUsedPct: number | null; measuredAt: string } | null;
  over_capacity: string | null;
  silos?: number;
}

export interface Alert {
  id: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  tenant_id: string | null;
  opened_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  totp_enabled: boolean;
  disabled: boolean;
}

export const sessionQuery = {
  queryKey: ['session'],
  queryFn: async () => {
    const session = await api.request<SessionInfo>('GET', '/api/auth/session');
    api.setCsrfToken(session.csrf_token);
    return session;
  },
  staleTime: 60_000,
};
