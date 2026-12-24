import { createApiClient } from '@argos/ui';
import { QueryClient } from '@tanstack/react-query';

export const api = createApiClient({ csrfHeader: 'x-argos-csrf' });
export const WORKSPACE_HEADER = 'x-argos-workspace';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 10_000 } },
});

// ---------------------------------------------------------------------------------------------
// Tipos das respostas (snake_case, como a API)

export const RESOURCES = [
  'contacts',
  'lists',
  'templates',
  'broadcasts',
  'automations',
  'transactional',
  'webhooks',
  'analytics',
  'settings',
] as const;
export type Resource = (typeof RESOURCES)[number];
export type Permission = `${Resource}.${'read' | 'write'}`;

export interface ConsoleUser {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
}

export interface Workspace {
  id: string;
  name: string;
  audit_retention_days: number;
  turnstile_site_key: string | null;
  turnstile_configured: boolean;
  track_opens: boolean;
  track_clicks: boolean;
  track_without_consent: boolean;
  tracking_domain: string | null;
  created_at: string;
}

export interface SessionWorkspace extends Workspace {
  permissions: Permission[];
}

export interface SessionInfo {
  user: ConsoleUser;
  stage: 'pending_2fa' | 'active';
  csrf_token: string;
  expires_at: string;
  totp_enabled: boolean;
  impersonator: { name: string; email: string; reason: string } | null;
  account: { slug: string; display_name: string } | null;
  workspaces: SessionWorkspace[];
  require_totp: boolean;
  needs_totp_setup: boolean;
}

export interface IssuedSession {
  user: ConsoleUser;
  stage: 'pending_2fa' | 'active';
  next: 'done' | 'totp_setup' | 'totp_verify';
}

export interface OpenInvoice {
  amount_cents: number;
  due_date: string;
  invoice_url: string;
  pix_copy_paste?: string;
  pix_qr_code_png_base64?: string;
  boleto_url?: string;
}

export interface AccountState {
  suspended: boolean;
  suspension: { reason: string; since: string; open_invoice: OpenInvoice | null } | null;
}

export interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  starts_at: string;
  ends_at: string | null;
}

export type LimitKey = 'contacts' | 'emails_per_month' | 'workspaces' | 'members';

export interface UsageOverview {
  account: { slug: string; display_name: string } | null;
  plan: { id: string; name: string } | null;
  limits: (Record<LimitKey, number | null> & Record<string, number | null>) | null;
  features: Record<string, boolean> | null;
  overage_enabled: boolean;
  usage: { contacts: number; workspaces: number; members: number; emails_this_month: number; emails_today: number };
}

export interface BillingSummary {
  billing_mode: 'standard' | 'custom_price' | 'discount' | 'courtesy';
  billing_cycle: 'monthly' | 'yearly';
  cycle_value_cents: number;
  courtesy_ends_at: string | null;
  next_due_date: string | null;
  payments: {
    description: string;
    due_date: string;
    value_cents: number;
    status: string;
    paid_on: string | null;
    invoice_url: string | null;
  }[];
  invoices: { number: string | null; status: string; value_cents: number; pdf_url: string | null }[];
}

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface Contact {
  id: string;
  email: string;
  external_id: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  address: Record<string, string> | null;
  language: string | null;
  timezone: string | null;
  custom: Record<string, unknown>;
  tracking: { opens: boolean | null; clicks: boolean | null; consent_at: string | null; consent_source: string | null };
  created_at: string;
  updated_at: string;
  /** Só no detalhe (`GET /v1/contacts/:id`). */
  subscriptions?: { list_id: string; list_name: string; status: SubscriptionStatus; updated_at: string }[];
}

export interface ContactEvent {
  id: string;
  kind: string;
  data: Record<string, unknown> | null;
  occurred_at: string;
}

export type FieldType = 'text' | 'number' | 'date' | 'json';

export interface CustomField {
  id: string;
  key: string;
  label: string;
  type: FieldType;
}

export type SubscriptionStatus = 'active' | 'pending' | 'unsubscribed' | 'bounced' | 'complained';

export interface MailingList {
  id: string;
  name: string;
  description: string | null;
  visibility: 'public' | 'private';
  double_opt_in: boolean;
  counts?: Record<SubscriptionStatus, number>;
  form_url?: string;
  created_at: string;
}

export interface ListMember {
  contact_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  status: SubscriptionStatus;
  source: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  created_at: string;
}

export interface ContactImport {
  id: string;
  filename: string;
  status: 'uploaded' | 'queued' | 'running' | 'completed' | 'failed';
  mapping: { columns: Record<string, string>; list_ids: string[]; update_existing: boolean } | null;
  total_rows: number;
  processed_rows: number;
  created: number;
  updated: number;
  skipped: number;
  errors_count: number;
  errors?: { row: number; message: string }[];
  failure: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
}

export interface ImportUpload {
  id: string;
  header: string[];
  preview: string[][];
  total_rows: number;
  suggested_mapping: Record<string, string>;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  permissions: Permission[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface Member {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
  activated: boolean;
  disabled: boolean;
  totp_enabled: boolean;
  workspaces: { workspace_id: string; permissions: Permission[] }[];
  created_at: string;
}

export interface AuditEntry {
  id: string;
  workspace_id: string | null;
  actor: string;
  impersonator: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  allowed: boolean;
  details: Record<string, unknown> | null;
  created_at: string;
}

export interface SessionRow {
  id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  last_seen_at: string;
  support: boolean;
  current: boolean;
}

export const sessionQuery = {
  queryKey: ['session'],
  queryFn: async () => {
    const session = await api.request<SessionInfo>('GET', '/console-api/session');
    api.setCsrfToken(session.csrf_token);
    return session;
  },
  staleTime: 60_000,
};
