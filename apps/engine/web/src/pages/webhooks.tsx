import { Alert, Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type MailingList, type Page } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import {
  WEBHOOK_EVENT_TYPES,
  type DeliveryStatus,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEventType,
} from '../ecosystem-api.ts';
import { formatDateTime } from '../format.ts';

interface SegmentRow {
  id: string;
  name: string;
}

const DELIVERY_TONE: Record<DeliveryStatus, 'success' | 'error' | 'warning' | 'neutral'> = {
  succeeded: 'success',
  failed: 'error',
  pending: 'warning',
  sending: 'warning',
  canceled: 'neutral',
};

function SecretBox({ title, intro, secret }: { title: string; intro?: string; secret: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <Alert tone="success">
      <p className="font-medium">{title}</p>
      {intro && <p className="text-sm">{intro}</p>}
      <code className="mt-2 block break-all rounded bg-white p-2 text-sm">{secret}</code>
      <Button
        className="mt-2"
        variant="secondary"
        onClick={() => {
          void navigator.clipboard.writeText(secret).then(() => {
            setCopied(true);
          });
        }}
      >
        {copied ? t('webhooks.copied') : t('webhooks.copy')}
      </Button>
    </Alert>
  );
}

function NewEndpoint({ onCreated }: { onCreated: (secret: string) => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('webhooks');
  const lists = useQuery({
    queryKey: useWorkspaceKey('lists'),
    queryFn: () => api.request<{ data: MailingList[] }>('GET', '/v1/lists'),
  });
  const segments = useQuery({
    queryKey: useWorkspaceKey('segments'),
    queryFn: () => api.request<{ data: SegmentRow[] }>('GET', '/v1/segments'),
  });
  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [events, setEvents] = useState<WebhookEventType[]>(['contact.created', 'contact.updated']);
  const [filter, setFilter] = useState('');
  const create = useMutation({
    mutationFn: () => {
      const [kind, id] = filter.split(':');
      return api.request<WebhookEndpoint & { secret: string }>('POST', '/v1/webhook-endpoints', {
        url,
        description: description || null,
        events,
        list_id: kind === 'list' ? id : null,
        segment_id: kind === 'segment' ? id : null,
      });
    },
    onSuccess: async (created) => {
      setUrl('');
      setDescription('');
      onCreated(created.secret);
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  return (
    <Section title={t('webhooks.new')}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <TextField
          label={t('webhooks.url')}
          hint={t('webhooks.urlHint')}
          type="url"
          required
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
          }}
        />
        <TextField
          label={t('webhooks.description')}
          value={description}
          onChange={(event) => {
            setDescription(event.target.value);
          }}
        />
        <fieldset>
          <legend className="mb-2 text-sm font-medium">{t('webhooks.events')}</legend>
          <div className="grid gap-1 sm:grid-cols-2">
            {WEBHOOK_EVENT_TYPES.map((type) => (
              <Checkbox
                key={type}
                label={t(`webhooks.eventTypes.${type}`)}
                checked={events.includes(type)}
                onChange={(checked) => {
                  setEvents(checked ? [...events, type] : events.filter((e) => e !== type));
                }}
              />
            ))}
          </div>
        </fieldset>
        <SelectField
          label={t('webhooks.filter')}
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
          }}
        >
          <option value="">{t('webhooks.filterNone')}</option>
          {(lists.data?.data ?? []).map((list) => (
            <option key={list.id} value={`list:${list.id}`}>
              {t('webhooks.filterList')}: {list.name}
            </option>
          ))}
          {(segments.data?.data ?? []).map((segment) => (
            <option key={segment.id} value={`segment:${segment.id}`}>
              {t('webhooks.filterSegment')}: {segment.name}
            </option>
          ))}
        </SelectField>
        <ErrorAlert error={create.error} />
        <div>
          <Button type="submit" disabled={create.isPending || events.length === 0}>
            {t('webhooks.create')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Deliveries({ endpoint }: { endpoint: WebhookEndpoint }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('webhook-deliveries', endpoint.id);
  const [open, setOpen] = useState<string | null>(null);
  const deliveries = useQuery({
    queryKey: key,
    queryFn: () =>
      api.request<Page<WebhookDelivery>>('GET', `/v1/webhook-endpoints/${endpoint.id}/deliveries?limit=50`),
  });
  const retry = useMutation({
    mutationFn: (id: string) => api.request('POST', `/v1/webhook-endpoints/${endpoint.id}/deliveries/${id}/attempts`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const rows = deliveries.data?.data ?? [];
  return (
    <div className="mt-3">
      <p className="mb-2 text-sm font-medium">{t('webhooks.deliveries')}</p>
      <ErrorAlert error={deliveries.error ?? retry.error} />
      <Table
        head={[
          t('webhooks.delivery.event'),
          t('webhooks.delivery.status'),
          t('webhooks.delivery.attempts'),
          t('webhooks.delivery.response'),
          t('webhooks.delivery.when'),
          '',
        ]}
        empty={deliveries.isSuccess && rows.length === 0 && <Empty>{t('webhooks.deliveriesEmpty')}</Empty>}
      >
        {rows.map((row) => (
          <tr key={row.id} className="align-top">
            <Cell>
              <button
                type="button"
                className="text-left text-brand-700 underline"
                onClick={() => {
                  setOpen(open === row.id ? null : row.id);
                }}
              >
                {row.event_type}
              </button>
              {open === row.id && (
                <pre className="mt-2 max-w-xl overflow-x-auto rounded bg-slate-100 p-2 text-xs">
                  {JSON.stringify(row.payload, null, 2)}
                </pre>
              )}
            </Cell>
            <Cell>
              <Badge tone={DELIVERY_TONE[row.status]}>{t(`webhooks.delivery.statuses.${row.status}`)}</Badge>
              {row.next_attempt_at && (
                <p className="text-xs text-slate-500">
                  {t('webhooks.delivery.next')}: {formatDateTime(row.next_attempt_at)}
                </p>
              )}
            </Cell>
            <Cell>{row.attempts}</Cell>
            <Cell>
              {row.response_status ?? '—'}
              {row.error && <p className="text-xs text-red-700">{row.error}</p>}
            </Cell>
            <Cell>{formatDateTime(row.last_attempt_at ?? row.created_at)}</Cell>
            <Cell>
              {endpoint.status === 'active' && (row.status === 'failed' || row.status === 'canceled') && (
                <Button
                  variant="secondary"
                  disabled={retry.isPending}
                  onClick={() => {
                    retry.mutate(row.id);
                  }}
                >
                  {t('webhooks.delivery.retry')}
                </Button>
              )}
            </Cell>
          </tr>
        ))}
      </Table>
    </div>
  );
}

function EndpointCard({ endpoint }: { endpoint: WebhookEndpoint }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('webhooks');
  const deliveriesKey = useWorkspaceKey('webhook-deliveries', endpoint.id);
  const [showDeliveries, setShowDeliveries] = useState(false);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: key });
    await queryClient.invalidateQueries({ queryKey: deliveriesKey });
  };
  const test = useMutation({
    mutationFn: () => api.request<WebhookDelivery>('POST', `/v1/webhook-endpoints/${endpoint.id}/test-deliveries`),
    onSuccess: refresh,
  });
  const rotate = useMutation({
    mutationFn: () => api.request<{ secret: string }>('POST', `/v1/webhook-endpoints/${endpoint.id}/secret`),
  });
  const toggle = useMutation({
    mutationFn: () =>
      api.request('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, {
        status: endpoint.status === 'active' ? 'disabled' : 'active',
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/webhook-endpoints/${endpoint.id}`),
    onSuccess: refresh,
  });
  const writable = can('webhooks.write');
  return (
    <Section
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span className="break-all">{endpoint.url}</span>
          <Badge tone={endpoint.status === 'active' ? 'success' : 'error'}>
            {t(`webhooks.status.${endpoint.status}`)}
          </Badge>
        </span>
      }
    >
      {endpoint.description && <p className="text-sm text-slate-600">{endpoint.description}</p>}
      <p className="text-sm text-slate-600">{endpoint.events.map((e) => t(`webhooks.eventTypes.${e}`)).join(' · ')}</p>
      {endpoint.disabled_reason && (
        <Alert tone="warning" className="mt-2">
          {t(`webhooks.disabledReason.${endpoint.disabled_reason}`)}
        </Alert>
      )}
      <p className="mt-2 text-xs text-slate-500">
        {t('webhooks.lastSuccess')}: {formatDateTime(endpoint.last_success_at)}
        {endpoint.consecutive_failures > 0 && ` · ${t('webhooks.failures', { count: endpoint.consecutive_failures })}`}
      </p>
      {rotate.data && <SecretBox title={t('webhooks.newSecret')} secret={rotate.data.secret} />}
      {test.data && (
        <p className="mt-2 text-sm">
          {t('webhooks.testResult', {
            status: `${t(`webhooks.delivery.statuses.${test.data.status}`)} (${String(test.data.response_status ?? test.data.error ?? '—')})`,
          })}
        </p>
      )}
      <ErrorAlert error={test.error ?? rotate.error ?? toggle.error ?? remove.error} />
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() => {
            setShowDeliveries(!showDeliveries);
          }}
        >
          {t('webhooks.deliveries')}
        </Button>
        {writable && (
          <>
            <Button
              variant="secondary"
              disabled={test.isPending}
              onClick={() => {
                test.mutate();
              }}
            >
              {t('webhooks.test')}
            </Button>
            <Button
              variant="secondary"
              disabled={toggle.isPending}
              onClick={() => {
                toggle.mutate();
              }}
            >
              {endpoint.status === 'active' ? t('webhooks.disable') : t('webhooks.enable')}
            </Button>
            <ConfirmButton
              label={t('webhooks.rotate')}
              confirmLabel={t('webhooks.rotateConfirm')}
              busy={rotate.isPending}
              onConfirm={() => {
                rotate.mutate();
              }}
            />
            <ConfirmButton
              label={t('webhooks.remove')}
              busy={remove.isPending}
              onConfirm={() => {
                remove.mutate();
              }}
            />
          </>
        )}
      </div>
      {showDeliveries && <Deliveries endpoint={endpoint} />}
    </Section>
  );
}

export function WebhooksPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const key = useWorkspaceKey('webhooks');
  const endpoints = useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: WebhookEndpoint[] }>('GET', '/v1/webhook-endpoints'),
  });
  const [secret, setSecret] = useState<string | null>(null);
  const rows = endpoints.data?.data ?? [];
  return (
    <>
      <PageHeader title={t('webhooks.title')} intro={t('webhooks.intro')} />
      <div className="flex flex-col gap-4">
        {secret && <SecretBox title={t('webhooks.createdTitle')} intro={t('webhooks.createdIntro')} secret={secret} />}
        {can('webhooks.write') && <NewEndpoint onCreated={setSecret} />}
        <ErrorAlert error={endpoints.error} />
        {endpoints.isSuccess && rows.length === 0 && <Empty>{t('webhooks.empty')}</Empty>}
        {rows.map((endpoint) => (
          <EndpointCard key={endpoint.id} endpoint={endpoint} />
        ))}
      </div>
    </>
  );
}
