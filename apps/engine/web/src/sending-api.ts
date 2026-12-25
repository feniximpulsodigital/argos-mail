/** Tipos da API de envio (`/v1/sending-domains`, `/v1/senders`, `/v1/templates`...). */

export interface DnsRecord {
  purpose: 'dkim' | 'mail_from_mx' | 'mail_from_spf' | 'dmarc';
  type: 'CNAME' | 'MX' | 'TXT';
  name: string;
  value: string;
  priority?: number;
}

export type DomainStatus = 'pending' | 'verified' | 'failed';

export interface SendingDomain {
  id: string;
  domain: string;
  mail_from_domain: string;
  status: DomainStatus;
  dkim_status: string;
  mail_from_status: string;
  records: DnsRecord[];
  dns: {
    nameservers: string[];
    provider: string | null;
    provider_id: string | null;
    provider_hint: string | null;
    mx: string[];
    spf: string | null;
    dmarc: string | null;
    checked_at: string;
  } | null;
  verified_at: string | null;
  last_checked_at: string | null;
  created_at: string;
}

export interface Sender {
  id: string;
  email: string;
  name: string;
  reply_to: string | null;
  is_default: boolean;
  domain_id: string;
  domain_verified?: boolean;
  created_at: string;
}

export type TemplateCategory = 'marketing' | 'transactional' | 'system';
export type TemplateEditorMode = 'blocks' | 'mjml';

export type Align = 'left' | 'center' | 'right';

export type LeafBlock =
  | { type: 'heading'; id: string; text: string; level: number; align: Align }
  | { type: 'text'; id: string; html: string; align: Align }
  | { type: 'button'; id: string; text: string; url: string; align: Align; background?: string; color?: string }
  | { type: 'image'; id: string; src: string; alt: string; href?: string; width?: number; align: Align }
  | { type: 'divider'; id: string }
  | { type: 'spacer'; id: string; height: number }
  | { type: 'html'; id: string; html: string }
  | { type: 'footer'; id: string; text: string };

export type Block = LeafBlock | { type: 'columns'; id: string; columns: LeafBlock[][] };

export interface TemplateSettings {
  background: string;
  content_background: string;
  text_color: string;
  link_color: string;
  font_family: string;
  width: number;
}

export interface TemplateDocument {
  version: 1;
  settings: TemplateSettings;
  blocks: Block[];
}

export interface TemplateSummary {
  id: string;
  name: string;
  category: TemplateCategory;
  current_version: number;
  created_at: string;
  updated_at: string;
}

export interface TemplateDetail extends TemplateSummary {
  subject: string;
  preheader: string;
  editor: TemplateEditorMode;
  document: TemplateDocument | null;
  mjml: string | null;
  text: string | null;
}

export interface TemplatePreview {
  ok: boolean;
  subject: string | null;
  html: string | null;
  text: string | null;
  errors: { part: string; message: string; line: number | null }[];
}

export interface TransactionalNotification {
  id: string;
  key: string;
  name: string;
  description: string | null;
  template_id: string;
  sender_id: string;
  track_opens: boolean;
  track_clicks: boolean;
  created_at: string;
}

export type MessageStatus =
  'queued' | 'sent' | 'delivered' | 'bounced' | 'complained' | 'rejected' | 'failed' | 'suppressed';

export interface MessageSummary {
  id: string;
  stream: 'transactional' | 'marketing' | 'system';
  status: MessageStatus;
  external_id: string | null;
  contact_id: string | null;
  notification_id: string | null;
  from: { email: string; name: string | null };
  reply_to: string | null;
  to: string;
  subject: string;
  error: string | null;
  attempts: number;
  metadata: Record<string, unknown>;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  opened_at: string | null;
  clicked_at: string | null;
}

export interface MessageDetail extends MessageSummary {
  cc: string[];
  bcc: string[];
  html: string | null;
  text: string | null;
  events: { kind: string; data: Record<string, unknown> | null; occurred_at: string }[];
}

export type HealthLevel = 'green' | 'yellow' | 'red';

export interface SendingHealth {
  level: HealthLevel;
  period_days: number;
  totals: {
    accepted: number;
    delivered: number;
    bounced: number;
    complained: number;
    rejected: number;
    failed: number;
    suppressed: number;
    queued: number;
    opened: number;
  };
  bounce_rate: number;
  complaint_rate: number;
  checks: { id: string; level: HealthLevel; message: string }[];
  domains: { id: string; domain: string; status: DomainStatus; verified_at: string | null }[];
}

export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'paused' | 'completed' | 'canceled' | 'failed';
export type AbMetric = 'open' | 'click' | 'manual';
export type BroadcastUtm = Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string>>;

export interface Broadcast {
  id: string;
  name: string;
  status: BroadcastStatus;
  list_ids: string[];
  segment_id: string | null;
  sender_id: string;
  utm: BroadcastUtm;
  track_opens: boolean;
  track_clicks: boolean;
  variants: {
    id: string;
    label: string;
    template_id: string;
    template_version: number | null;
    subject: string | null;
  }[];
  ab_test: { sample_percent: number; wait_hours: number; metric: AbMetric } | null;
  ab_state: 'testing' | 'waiting' | 'decided' | null;
  winner_variant_id: string | null;
  test_ends_at: string | null;
  scheduled_at: string | null;
  timezone: string;
  recipients_count: number | null;
  started_at: string | null;
  paused_at: string | null;
  completed_at: string | null;
  canceled_at: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface FunnelCounts {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
}

export interface BroadcastReport {
  broadcast: Broadcast;
  recipients: number;
  queue: { pending: number; failed: number; skipped: number; canceled: number };
  funnel: FunnelCounts;
  variants: ({ id: string; label: string } & FunnelCounts)[];
  links: { url: string; clicks: number; unique_clicks: number }[];
}

export type RecipientStage =
  | 'sent'
  | 'delivered'
  | 'opened'
  | 'clicked'
  | 'bounced'
  | 'complained'
  | 'unsubscribed'
  | 'failed'
  | 'pending'
  | 'skipped';

export interface BroadcastRecipient {
  contact_id: string | null;
  email: string;
  message_id: string | null;
  status: string;
  error: string | null;
  at: string;
}
