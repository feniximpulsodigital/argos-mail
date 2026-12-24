import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Page } from '../api.ts';
import { Cell, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import type { MessageDetail, MessageStatus, MessageSummary } from '../sending-api.ts';

const STATUSES: MessageStatus[] = [
  'queued',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'rejected',
  'failed',
  'suppressed',
];
const STREAMS = ['transactional', 'marketing', 'system'] as const;

export const STATUS_TONES: Record<MessageStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  queued: 'neutral',
  sent: 'neutral',
  delivered: 'success',
  bounced: 'error',
  complained: 'error',
  rejected: 'error',
  failed: 'error',
  suppressed: 'warning',
};

export function MessagesPage() {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState({ q: '', status: '', stream: '' });
  const key = useWorkspaceKey('messages', filters);
  const messages = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (filters.q) params.set('q', filters.q);
      if (filters.status) params.set('status', filters.status);
      if (filters.stream) params.set('stream', filters.stream);
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<MessageSummary>>('GET', `/v1/messages?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = messages.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <>
      <PageHeader title={t('messageLog.title')} intro={t('messageLog.intro')} />
      <Section>
        <form
          className="mb-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setFilters({ ...filters, q: search.trim() });
          }}
        >
          <TextField
            label={t('messageLog.search')}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
          <SelectField
            label={t('messageLog.status')}
            value={filters.status}
            onChange={(event) => {
              setFilters({ ...filters, status: event.target.value });
            }}
          >
            <option value="">{t('messageLog.any')}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(`messageLog.statuses.${status}`)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={t('messageLog.stream')}
            value={filters.stream}
            onChange={(event) => {
              setFilters({ ...filters, stream: event.target.value });
            }}
          >
            <option value="">{t('messageLog.any')}</option>
            {STREAMS.map((stream) => (
              <option key={stream} value={stream}>
                {t(`messageLog.streams.${stream}`)}
              </option>
            ))}
          </SelectField>
          <Button type="submit" variant="secondary">
            {t('messageLog.filter')}
          </Button>
        </form>
        <ErrorAlert error={messages.error} />
        <Table
          head={[t('messageLog.to'), t('messageLog.subject'), t('messageLog.status'), t('messageLog.when')]}
          empty={rows.length === 0 ? <Empty>{t('messageLog.empty')}</Empty> : undefined}
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-slate-100">
              <Cell>
                <Link
                  to="/messages/$messageId"
                  params={{ messageId: row.id }}
                  className="font-medium text-brand-700 hover:underline"
                >
                  {row.to}
                </Link>
              </Cell>
              <Cell>{row.subject}</Cell>
              <Cell>
                <Badge tone={STATUS_TONES[row.status]}>{t(`messageLog.statuses.${row.status}`)}</Badge>
              </Cell>
              <Cell>{formatDateTime(row.created_at)}</Cell>
            </tr>
          ))}
        </Table>
        {messages.hasNextPage && (
          <div className="mt-4">
            <Button
              variant="secondary"
              disabled={messages.isFetchingNextPage}
              onClick={() => void messages.fetchNextPage()}
            >
              {t('common.loadMore')}
            </Button>
          </div>
        )}
      </Section>
    </>
  );
}

function eventLabel(t: (key: string) => string, kind: string): string {
  const known = ['sent', 'delivered', 'bounce', 'soft_bounce', 'complaint', 'reject', 'delivery_delay'];
  const more = ['rendering_failure', 'open', 'click', 'failed'];
  return [...known, ...more].includes(kind) ? t(`messageLog.eventKinds.${kind}`) : kind;
}

export function MessageDetailPage() {
  const { t } = useTranslation();
  const { messageId = '' } = useParams({ strict: false });
  const key = useWorkspaceKey('message', messageId);
  const message = useQuery({
    queryKey: key,
    queryFn: () => api.request<MessageDetail>('GET', `/v1/messages/${messageId}`),
  });
  if (!message.data) return <ErrorAlert error={message.error} />;
  const data = message.data;
  const meta = Object.keys(data.metadata).length > 0 ? JSON.stringify(data.metadata, null, 2) : null;
  return (
    <>
      <PageHeader
        title={data.subject}
        intro={<Badge tone={STATUS_TONES[data.status]}>{t(`messageLog.statuses.${data.status}`)}</Badge>}
        actions={
          <Link to="/messages">
            <Button variant="secondary">{t('common.back')}</Button>
          </Link>
        }
      />
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="flex flex-col gap-4">
          <Section>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-slate-500">{t('messageLog.from')}</dt>
              <dd>{data.from.name ? `${data.from.name} <${data.from.email}>` : data.from.email}</dd>
              <dt className="text-slate-500">{t('messageLog.to')}</dt>
              <dd>{data.to}</dd>
              {data.cc.length > 0 && (
                <>
                  <dt className="text-slate-500">{t('messageLog.cc')}</dt>
                  <dd>{data.cc.join(', ')}</dd>
                </>
              )}
              {data.bcc.length > 0 && (
                <>
                  <dt className="text-slate-500">{t('messageLog.bcc')}</dt>
                  <dd>{data.bcc.join(', ')}</dd>
                </>
              )}
              <dt className="text-slate-500">{t('messageLog.stream')}</dt>
              <dd>{t(`messageLog.streams.${data.stream}`)}</dd>
              {data.external_id && (
                <>
                  <dt className="text-slate-500">external_id</dt>
                  <dd>
                    <code>{data.external_id}</code>
                  </dd>
                </>
              )}
              {data.error && (
                <>
                  <dt className="text-slate-500">{t('messageLog.error')}</dt>
                  <dd className="text-red-700">{data.error}</dd>
                </>
              )}
            </dl>
          </Section>
          <Section title={t('messageLog.events')}>
            <ol className="flex flex-col gap-2 border-l border-slate-200 pl-4 text-sm" data-testid="message-events">
              {data.events.map((event, index) => (
                <li key={index}>
                  <span className="font-medium">{eventLabel(t, event.kind)}</span>{' '}
                  <span className="text-slate-500">{formatDateTime(event.occurred_at)}</span>
                </li>
              ))}
            </ol>
          </Section>
          {meta && (
            <Section title={t('messageLog.metadata')}>
              <pre className="overflow-x-auto rounded bg-slate-100 p-2 text-xs">{meta}</pre>
            </Section>
          )}
        </div>
        <Section title={t('messageLog.content')}>
          {data.html ? (
            <iframe
              title={t('messageLog.content')}
              sandbox=""
              srcDoc={data.html}
              className="h-[640px] w-full rounded border border-slate-200 bg-white"
            />
          ) : (
            <pre className="whitespace-pre-wrap text-sm">{data.text ?? '—'}</pre>
          )}
        </Section>
      </div>
    </>
  );
}
