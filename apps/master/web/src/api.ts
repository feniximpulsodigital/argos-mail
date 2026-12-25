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
  public_ipv4: string | null;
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

export interface PlatformSettings {
  asaas: {
    environment: 'sandbox' | 'production';
    has_api_key: boolean;
    webhook_id: string | null;
    webhook_url: string;
    production_allowed: boolean;
  };
  fiscal: {
    municipal_service_id: string | null;
    municipal_service_code: string | null;
    municipal_service_name: string;
    service_description: string;
    observations: string;
    iss_bp: number;
    retain_iss: boolean;
    pis_bp: number;
    cofins_bp: number;
    csll_bp: number;
    inss_bp: number;
    ir_bp: number;
  } | null;
  billing: {
    stop_engine_after_days: number;
    min_charge_cents: number;
    upgrade_due_days: number;
    manual_first_due_days: number;
    courtesy_default_end_action: 'convert' | 'suspend';
  };
  costs: {
    send_cost_usd_micros_per_thousand: number;
    usd_brl_cents: number;
    infra_cost_cents_per_silo: number;
    payment_fee_bp: number;
    payment_fee_fixed_cents: number;
    tax_bp: number;
  };
}

export interface PaymentRow {
  id: string;
  asaas_payment_id: string;
  kind: 'subscription' | 'proration' | 'overage' | 'other';
  value_cents: number;
  credit_applied_cents: number;
  status: string;
  due_date: string;
  paid_on: string | null;
  description: string;
  invoice_url: string | null;
  bank_slip_url: string | null;
  deleted: boolean;
}

export interface BillingOverview {
  cycle_value_cents: number;
  pending_adjustment_cents: number;
  grace_until: string | null;
  suspension_cause: 'billing' | 'courtesy' | 'manual' | null;
  suspended_at: string | null;
  discount_cycles_used: number;
  asaas_customer_id: string | null;
  subscription: {
    asaas_subscription_id: string;
    billing_cycle: 'monthly' | 'yearly';
    value_cents: number;
    status: string;
    invoice_settings_configured: boolean;
  } | null;
  payments: PaymentRow[];
  invoices: {
    id: string;
    asaas_invoice_id: string;
    asaas_payment_id: string | null;
    status: string;
    value_cents: number | null;
    number: string | null;
    pdf_url: string | null;
    xml_url: string | null;
    status_description: string | null;
  }[];
}

export interface PlanChangeSimulation {
  from_plan: { id: string; name: string; billing_cycle: 'monthly' | 'yearly'; value_cents: number };
  to_plan: { id: string; name: string; billing_cycle: 'monthly' | 'yearly'; value_cents: number };
  outcome: 'charge_now' | 'next_invoice_debit' | 'next_invoice_credit' | 'none';
  amount_cents: number;
  remaining_days: number | null;
  cycle_days: number | null;
  new_value_from: string | null;
  charge_due_date: string | null;
  blockers: { resource: 'contacts' | 'workspaces' | 'members'; current: number; limit: number }[];
}

export interface PriceMigration {
  id: string;
  to_version: number;
  notice_days: number;
  effective_on: string;
  status: 'scheduled' | 'applied' | 'canceled';
  notified_count: number;
  applied_count: number;
  failed_count: number;
}

export interface PriceMigrations {
  data: PriceMigration[];
  preview: { to_version: number; affected: number };
}

export interface FinanceSummary {
  mrr_cents: number;
  arr_cents: number;
  tenants_by_status: Partial<Record<TenantStatus, number>>;
  paying_tenants: number;
  courtesy_tenants: number;
  churn_30d: { canceled: number; rate_bp: number };
  forecast_30d_cents: number;
  forecast_30d_payments: number;
  overdue_cents: number;
  overdue_payments: number;
  overdue_tenants: number;
  received_30d_cents: number;
}

export interface MarginRow {
  revenue_cents: number;
  send_cost_cents: number;
  infra_cost_cents: number;
  payment_fee_cents: number;
  tax_cents: number;
  margin_cents: number;
}

export interface Margins {
  tenants: (MarginRow & {
    tenant_id: string;
    slug: string;
    display_name: string;
    billing_mode: BillingMode;
    plan_name: string;
    emails_30d: number;
  })[];
  plans: (MarginRow & { plan_id: string; plan_name: string; tenants: number })[];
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
