/** Tipos das respostas do ecossistema: webhooks, arquivos, retenção, marca e domínio do console. */

export const WEBHOOK_EVENT_TYPES = [
  'contact.created',
  'contact.updated',
  'contact.deleted',
  'contact.subscribed',
  'contact.unsubscribed',
  'email.sent',
  'email.delivered',
  'email.delayed',
  'email.opened',
  'email.clicked',
  'email.bounced',
  'email.soft_bounced',
  'email.complained',
  'email.rejected',
  'email.failed',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string | null;
  events: WebhookEventType[];
  list_id: string | null;
  segment_id: string | null;
  status: 'active' | 'disabled';
  disabled_reason: 'gone' | 'failures' | 'manual' | null;
  disabled_at: string | null;
  consecutive_failures: number;
  last_success_at: string | null;
  last_failure_at: string | null;
  created_at: string;
}

export type DeliveryStatus = 'pending' | 'sending' | 'succeeded' | 'failed' | 'canceled';

export interface WebhookDelivery {
  id: string;
  event_type: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  response_status: number | null;
  response_body: string | null;
  error: string | null;
  duration_ms: number | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface StoredFile {
  id: string;
  name: string;
  content_type: string;
  size_bytes: number;
  status: 'pending' | 'ready';
  url: string;
  created_at: string;
}

export interface FileList {
  data: StoredFile[];
  next_cursor: string | null;
  storage: { used_bytes: number; limit_bytes: number | null; enabled: boolean };
}

export interface UploadTicket {
  file: StoredFile;
  upload: { url: string; method: 'PUT'; headers: Record<string, string>; expires_at: string };
}

export interface RetentionSettings {
  messages_days: number | null;
  contact_events_days: number | null;
  custom_events_days: number | null;
  journeys_days: number | null;
  ai_conversations_days: number | null;
  inactive_contacts_days: number | null;
  plan_messages_days: number | null;
  effective_messages_days: number | null;
}
export type RetentionKey = Exclude<keyof RetentionSettings, 'plan_messages_days' | 'effective_messages_days'>;
export const RETENTION_KEYS: RetentionKey[] = [
  'messages_days',
  'contact_events_days',
  'custom_events_days',
  'journeys_days',
  'ai_conversations_days',
  'inactive_contacts_days',
];

export interface SavedBrand {
  name: string | null;
  logo_url: string | null;
  primary_color: string | null;
  accent_color: string | null;
}

export interface BrandSettings {
  available: boolean;
  saved: SavedBrand | null;
  effective: { name: string; logo_url: string | null; primary_color: string; accent_color: string; custom: boolean };
}

export interface ConsoleDomain {
  available: boolean;
  domain: string | null;
  status: 'pending' | 'active' | 'failed' | null;
  error: string | null;
  checked_at: string | null;
  cname_target: string;
}

export interface CloudflareResult {
  type: string;
  name: string;
  purpose: string;
  outcome: 'created' | 'exists' | 'conflict' | 'skipped' | 'error';
  detail: string | null;
}
