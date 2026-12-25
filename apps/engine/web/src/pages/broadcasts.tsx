import { Alert, Badge, Button, SelectField, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Page } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import type {
  AbMetric,
  Broadcast,
  BroadcastRecipient,
  BroadcastReport,
  BroadcastStatus,
  BroadcastUtm,
  FunnelCounts,
  RecipientStage,
} from '../sending-api.ts';
import { useLists } from './contacts.tsx';
import { useSegments } from './segments.tsx';
import { useSenders } from './senders.tsx';
import { useTemplates } from './templates.tsx';

const TONES: Record<BroadcastStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  draft: 'neutral',
  scheduled: 'warning',
  sending: 'warning',
  paused: 'warning',
  completed: 'success',
  canceled: 'neutral',
  failed: 'error',
};
const EDITABLE: BroadcastStatus[] = ['draft', 'scheduled'];
const TIMEZONES = [
  'America/Sao_Paulo',
  'America/Manaus',
  'America/Cuiaba',
  'America/Belem',
  'America/Fortaleza',
  'America/Recife',
  'America/Rio_Branco',
  'America/Noronha',
  'Europe/Lisbon',
  'UTC',
];
const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const;
const FUNNEL_KEYS: (keyof FunnelCounts)[] = [
  'sent',
  'delivered',
  'opened',
  'clicked',
  'bounced',
  'complained',
  'unsubscribed',
];
const STAGES: RecipientStage[] = [
  'sent',
  'delivered',
  'opened',
  'clicked',
  'bounced',
  'complained',
  'unsubscribed',
  'failed',
  'pending',
  'skipped',
];

export function BroadcastsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const key = useWorkspaceKey('broadcasts');
  const broadcasts = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<Broadcast>>('GET', `/v1/broadcasts?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = broadcasts.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <>
      <PageHeader
        title={t('broadcasts.title')}
        intro={t('broadcasts.intro')}
        actions={
          can('broadcasts.write') && (
            <Link to="/broadcasts/$broadcastId" params={{ broadcastId: 'new' }}>
              <Button>{t('broadcasts.new')}</Button>
            </Link>
          )
        }
      />
      <Section>
        <ErrorAlert error={broadcasts.error} />
        <Table
          head={[t('broadcasts.name'), t('broadcasts.status'), t('broadcasts.recipients'), t('broadcasts.createdAt')]}
          empty={rows.length === 0 ? <Empty>{t('broadcasts.empty')}</Empty> : undefined}
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-slate-100">
              <Cell>
                <Link
                  to="/broadcasts/$broadcastId"
                  params={{ broadcastId: row.id }}
                  className="font-medium text-brand-700 hover:underline"
                >
                  {row.name}
                </Link>
              </Cell>
              <Cell>
                <Badge tone={TONES[row.status]}>{t(`broadcasts.statuses.${row.status}`)}</Badge>
              </Cell>
              <Cell>{row.recipients_count === null ? '—' : row.recipients_count.toLocaleString('pt-BR')}</Cell>
              <Cell>{formatDateTime(row.created_at)}</Cell>
            </tr>
          ))}
        </Table>
        {broadcasts.hasNextPage && (
          <div className="mt-4">
            <Button
              variant="secondary"
              disabled={broadcasts.isFetchingNextPage}
              onClick={() => void broadcasts.fetchNextPage()}
            >
              {t('common.loadMore')}
            </Button>
          </div>
        )}
      </Section>
    </>
  );
}

interface Draft {
  name: string;
  list_ids: string[];
  segment_id: string;
  sender_id: string;
  variants: { template_id: string; subject: string }[];
  ab: boolean;
  sample_percent: number;
  wait_hours: number;
  metric: AbMetric;
  utm: BroadcastUtm;
  track_opens: boolean;
  track_clicks: boolean;
}

function draftOf(b: Broadcast | undefined): Draft {
  return {
    name: b?.name ?? '',
    list_ids: b?.list_ids ?? [],
    segment_id: b?.segment_id ?? '',
    sender_id: b?.sender_id ?? '',
    variants: b?.variants.map((v) => ({ template_id: v.template_id, subject: v.subject ?? '' })) ?? [
      { template_id: '', subject: '' },
    ],
    ab: Boolean(b?.ab_test),
    sample_percent: b?.ab_test?.sample_percent ?? 20,
    wait_hours: b?.ab_test?.wait_hours ?? 4,
    metric: b?.ab_test?.metric ?? 'open',
    utm: b?.utm ?? {},
    track_opens: b?.track_opens ?? true,
    track_clicks: b?.track_clicks ?? true,
  };
}

function bodyOf(draft: Draft, defaults: { sender: string; template: string }) {
  const variants = (draft.ab ? draft.variants : draft.variants.slice(0, 1)).map((v) => ({
    template_id: v.template_id === '' ? defaults.template : v.template_id,
    subject: v.subject.trim() === '' ? null : v.subject.trim(),
  }));
  return {
    name: draft.name,
    list_ids: draft.list_ids,
    segment_id: draft.segment_id === '' ? null : draft.segment_id,
    sender_id: draft.sender_id === '' ? defaults.sender : draft.sender_id,
    variants,
    ab_test: draft.ab
      ? { sample_percent: draft.sample_percent, wait_hours: draft.wait_hours, metric: draft.metric }
      : null,
    utm: Object.fromEntries(Object.entries(draft.utm).filter(([, value]) => value && value.trim() !== '')),
    track_opens: draft.track_opens,
    track_clicks: draft.track_clicks,
  };
}

function AudienceEstimate({ listIds, segmentId }: { listIds: string[]; segmentId: string }) {
  const { t } = useTranslation();
  const key = useWorkspaceKey('audience', listIds, segmentId);
  const estimate = useQuery({
    queryKey: key,
    enabled: listIds.length > 0,
    queryFn: () =>
      api.request<{ recipients: number }>('POST', '/v1/audience-estimates', {
        list_ids: listIds,
        segment_id: segmentId === '' ? null : segmentId,
      }),
  });
  if (!estimate.data) return null;
  return (
    <p className="text-sm text-slate-600" data-testid="audience-estimate">
      {t('broadcasts.estimate', { count: estimate.data.recipients })}
    </p>
  );
}

function BroadcastForm({ broadcast, readOnly }: { broadcast: Broadcast | undefined; readOnly: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workspaceKey = useWorkspaceKey();
  const lists = useLists();
  const senders = useSenders();
  const templates = useTemplates();
  const segmentRows = useSegments().data?.data ?? [];
  const [draft, setDraft] = useState<Draft>(() => draftOf(broadcast));
  const listRows = lists.data?.data ?? [];
  const senderRows = senders.data?.data ?? [];
  const templateRows = (templates.data?.data ?? []).filter((item) => item.category === 'marketing');
  const defaults = {
    sender: (senderRows.find((s) => s.is_default) ?? senderRows[0])?.id ?? '',
    template: templateRows[0]?.id ?? '',
  };
  const save = useMutation({
    mutationFn: () =>
      broadcast
        ? api.request<Broadcast>('PATCH', `/v1/broadcasts/${broadcast.id}`, bodyOf(draft, defaults))
        : api.request<Broadcast>('POST', '/v1/broadcasts', bodyOf(draft, defaults)),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      if (!broadcast) await navigate({ to: '/broadcasts/$broadcastId', params: { broadcastId: saved.id } });
    },
  });
  if (lists.isSuccess && senders.isSuccess && templates.isSuccess) {
    if (listRows.length === 0 || senderRows.length === 0 || templateRows.length === 0) {
      return <Alert tone="info">{t('broadcasts.needs')}</Alert>;
    }
  }
  const setVariant = (index: number, patch: Partial<Draft['variants'][number]>) => {
    setDraft({ ...draft, variants: draft.variants.map((v, i) => (i === index ? { ...v, ...patch } : v)) });
  };
  const shownVariants = draft.ab ? draft.variants : draft.variants.slice(0, 1);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <fieldset disabled={readOnly} className="flex flex-col gap-4">
        <Section>
          <TextField
            label={t('broadcasts.name')}
            required
            value={draft.name}
            onChange={(event) => {
              setDraft({ ...draft, name: event.target.value });
            }}
          />
        </Section>
        <Section title={t('broadcasts.audience')}>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">{t('broadcasts.lists')}</span>
            {listRows.map((list) => (
              <Checkbox
                key={list.id}
                label={list.name}
                checked={draft.list_ids.includes(list.id)}
                onChange={(checked) => {
                  setDraft({
                    ...draft,
                    list_ids: checked ? [...draft.list_ids, list.id] : draft.list_ids.filter((id) => id !== list.id),
                  });
                }}
              />
            ))}
            <SelectField
              label={t('broadcasts.segment')}
              value={draft.segment_id}
              onChange={(event) => {
                setDraft({ ...draft, segment_id: event.target.value });
              }}
            >
              <option value="">{t('broadcasts.noSegment')}</option>
              {segmentRows.map((segment) => (
                <option key={segment.id} value={segment.id}>
                  {segment.name}
                </option>
              ))}
            </SelectField>
            <AudienceEstimate listIds={draft.list_ids} segmentId={draft.segment_id} />
          </div>
        </Section>
        <Section title={t('broadcasts.content')}>
          <div className="flex flex-col gap-3">
            <SelectField
              label={t('broadcasts.sender')}
              value={draft.sender_id === '' ? defaults.sender : draft.sender_id}
              onChange={(event) => {
                setDraft({ ...draft, sender_id: event.target.value });
              }}
            >
              {senderRows.map((sender) => (
                <option key={sender.id} value={sender.id}>
                  {sender.name} &lt;{sender.email}&gt;
                </option>
              ))}
            </SelectField>
            {shownVariants.map((variant, index) => (
              <div key={index} className="grid gap-3 rounded-md border border-slate-200 p-3 md:grid-cols-2">
                {draft.ab && (
                  <div className="flex items-center justify-between md:col-span-2">
                    <span className="font-medium">
                      {t('broadcasts.variant', { label: String.fromCharCode(65 + index) })}
                    </span>
                    {draft.variants.length > 2 && (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setDraft({ ...draft, variants: draft.variants.filter((_, i) => i !== index) });
                        }}
                      >
                        {t('broadcasts.removeVariant')}
                      </Button>
                    )}
                  </div>
                )}
                <SelectField
                  label={t('broadcasts.template')}
                  value={variant.template_id === '' ? defaults.template : variant.template_id}
                  onChange={(event) => {
                    setVariant(index, { template_id: event.target.value });
                  }}
                >
                  {templateRows.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                    </option>
                  ))}
                </SelectField>
                <TextField
                  label={t('broadcasts.subjectOverride')}
                  value={variant.subject}
                  onChange={(event) => {
                    setVariant(index, { subject: event.target.value });
                  }}
                />
              </div>
            ))}
          </div>
        </Section>
        <Section title={t('broadcasts.abTest')}>
          <div className="flex flex-col gap-3">
            <Checkbox
              label={t('broadcasts.abEnable')}
              hint={t('broadcasts.abHint')}
              checked={draft.ab}
              onChange={(checked) => {
                const variants =
                  checked && draft.variants.length < 2
                    ? [...draft.variants, { template_id: '', subject: '' }]
                    : draft.variants;
                setDraft({ ...draft, ab: checked, variants });
              }}
            />
            {draft.ab && (
              <div className="grid gap-3 md:grid-cols-3">
                <TextField
                  label={t('broadcasts.samplePercent')}
                  type="number"
                  min={2}
                  max={50}
                  value={draft.sample_percent}
                  onChange={(event) => {
                    setDraft({ ...draft, sample_percent: Number(event.target.value) });
                  }}
                />
                <TextField
                  label={t('broadcasts.waitHours')}
                  type="number"
                  min={1}
                  max={168}
                  value={draft.wait_hours}
                  onChange={(event) => {
                    setDraft({ ...draft, wait_hours: Number(event.target.value) });
                  }}
                />
                <SelectField
                  label={t('broadcasts.metric')}
                  value={draft.metric}
                  onChange={(event) => {
                    setDraft({ ...draft, metric: event.target.value as AbMetric });
                  }}
                >
                  {(['open', 'click', 'manual'] as const).map((metric) => (
                    <option key={metric} value={metric}>
                      {t(`broadcasts.metrics.${metric}`)}
                    </option>
                  ))}
                </SelectField>
                {draft.variants.length < 4 && (
                  <div>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setDraft({ ...draft, variants: [...draft.variants, { template_id: '', subject: '' }] });
                      }}
                    >
                      {t('broadcasts.addVariant')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </Section>
        <Section title={t('broadcasts.utm')}>
          <p className="mb-2 text-xs text-slate-500">{t('broadcasts.utmHint')}</p>
          <div className="grid gap-3 md:grid-cols-5">
            {UTM_KEYS.map((key) => (
              <TextField
                key={key}
                label={t(`broadcasts.utmFields.${key}`)}
                value={draft.utm[key] ?? ''}
                onChange={(event) => {
                  setDraft({ ...draft, utm: { ...draft.utm, [key]: event.target.value } });
                }}
              />
            ))}
          </div>
        </Section>
        <Section title={t('broadcasts.tracking')}>
          <div className="flex flex-col gap-2">
            <Checkbox
              label={t('broadcasts.trackOpens')}
              checked={draft.track_opens}
              onChange={(checked) => {
                setDraft({ ...draft, track_opens: checked });
              }}
            />
            <Checkbox
              label={t('broadcasts.trackClicks')}
              checked={draft.track_clicks}
              onChange={(checked) => {
                setDraft({ ...draft, track_clicks: checked });
              }}
            />
          </div>
        </Section>
      </fieldset>
      {!readOnly && (
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={save.isPending}>
            {t('broadcasts.save')}
          </Button>
          {save.isSuccess && <Alert tone="success">{t('broadcasts.saved')}</Alert>}
        </div>
      )}
      <ErrorAlert error={save.error} />
    </form>
  );
}

function StateActions({ broadcast }: { broadcast: Broadcast }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const workspaceKey = useWorkspaceKey();
  const [when, setWhen] = useState('');
  const [timezone, setTimezone] = useState(broadcast.timezone);
  const change = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.request<Broadcast>('PUT', `/v1/broadcasts/${broadcast.id}/state`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceKey }),
  });
  const retry = useMutation({
    mutationFn: () => api.request<{ recipients: number }>('POST', `/v1/broadcasts/${broadcast.id}/retries`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceKey }),
  });
  const status = broadcast.status;
  return (
    <Section>
      <div className="flex flex-col gap-3">
        {broadcast.scheduled_at && status === 'scheduled' && (
          <Alert tone="info">
            {t('broadcasts.scheduledFor', {
              time: formatDateTime(broadcast.scheduled_at),
              timezone: broadcast.timezone,
            })}
          </Alert>
        )}
        {broadcast.failure_reason && (
          <Alert tone="error">{t('broadcasts.failureReason', { reason: broadcast.failure_reason })}</Alert>
        )}
        <div className="flex flex-wrap items-end gap-2">
          {(status === 'draft' || status === 'scheduled') && (
            <ConfirmButton
              label={t('broadcasts.sendNow')}
              confirmLabel={t('broadcasts.sendNowConfirm')}
              busy={change.isPending}
              onConfirm={() => {
                change.mutate({ status: 'sending' });
              }}
            />
          )}
          {status === 'sending' && (
            <Button
              variant="secondary"
              onClick={() => {
                change.mutate({ status: 'paused' });
              }}
            >
              {t('broadcasts.pause')}
            </Button>
          )}
          {(status === 'paused' || status === 'failed') && (
            <Button
              onClick={() => {
                change.mutate({ status: 'sending' });
              }}
            >
              {t('broadcasts.resume')}
            </Button>
          )}
          {status === 'scheduled' && (
            <Button
              variant="secondary"
              onClick={() => {
                change.mutate({ status: 'draft' });
              }}
            >
              {t('broadcasts.unschedule')}
            </Button>
          )}
          {(status === 'scheduled' || status === 'sending' || status === 'paused' || status === 'failed') && (
            <ConfirmButton
              label={t('broadcasts.cancel')}
              busy={change.isPending}
              onConfirm={() => {
                change.mutate({ status: 'canceled' });
              }}
            />
          )}
          {(status === 'completed' || status === 'sending' || status === 'paused' || status === 'failed') && (
            <Button
              variant="secondary"
              disabled={retry.isPending}
              onClick={() => {
                retry.mutate();
              }}
            >
              {t('broadcasts.retry')}
            </Button>
          )}
        </div>
        {(status === 'draft' || status === 'scheduled') && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              change.mutate({ status: 'scheduled', scheduled_local: when, timezone });
            }}
          >
            <TextField
              label={t('broadcasts.scheduleAt')}
              type="datetime-local"
              required
              value={when}
              onChange={(event) => {
                setWhen(event.target.value);
              }}
            />
            <SelectField
              label={t('broadcasts.timezone')}
              value={timezone}
              onChange={(event) => {
                setTimezone(event.target.value);
              }}
            >
              {TIMEZONES.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </SelectField>
            <Button type="submit" variant="secondary" disabled={change.isPending}>
              {t('broadcasts.schedule')}
            </Button>
          </form>
        )}
        {retry.isSuccess && <Alert tone="success">{t('broadcasts.retried', { count: retry.data.recipients })}</Alert>}
        <ErrorAlert error={change.error ?? retry.error} />
      </div>
    </Section>
  );
}

function AbPanel({ broadcast }: { broadcast: Broadcast }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const workspaceKey = useWorkspaceKey();
  const choose = useMutation({
    mutationFn: (variantId: string) =>
      api.request('PUT', `/v1/broadcasts/${broadcast.id}/winner`, { variant_id: variantId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceKey }),
  });
  if (!broadcast.ab_test || !broadcast.ab_state) return null;
  const winner = broadcast.variants.find((v) => v.id === broadcast.winner_variant_id);
  return (
    <Section title={t('broadcasts.abTest')}>
      {broadcast.ab_state === 'decided' && winner && (
        <Alert tone="success">{t('broadcasts.abDecided', { label: winner.label })}</Alert>
      )}
      {broadcast.ab_state === 'waiting' && (
        <Alert tone="info">
          {broadcast.ab_test.metric === 'manual'
            ? t('broadcasts.abManual')
            : t('broadcasts.abWaiting', { time: formatDateTime(broadcast.test_ends_at) })}
        </Alert>
      )}
      {broadcast.ab_state !== 'decided' && (
        <div className="mt-3 flex flex-wrap gap-2">
          {broadcast.variants.map((variant) => (
            <Button
              key={variant.id}
              variant="secondary"
              disabled={choose.isPending}
              onClick={() => {
                choose.mutate(variant.id);
              }}
            >
              {t('broadcasts.chooseWinner', { label: variant.label })}
            </Button>
          ))}
        </div>
      )}
      <ErrorAlert error={choose.error} />
    </Section>
  );
}

function Recipients({ broadcastId }: { broadcastId: string }) {
  const { t } = useTranslation();
  const [stage, setStage] = useState<RecipientStage>('sent');
  const key = useWorkspaceKey('broadcast-recipients', broadcastId, stage);
  const recipients = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ stage, limit: '50' });
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<BroadcastRecipient>>(
        'GET',
        `/v1/broadcasts/${broadcastId}/recipients?${params.toString()}`,
      );
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = recipients.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <Section title={t('broadcasts.who')}>
      <div className="mb-3">
        <SelectField
          label={t('broadcasts.stage')}
          value={stage}
          onChange={(event) => {
            setStage(event.target.value as RecipientStage);
          }}
        >
          {STAGES.map((item) => (
            <option key={item} value={item}>
              {t(`broadcasts.stages.${item}`)}
            </option>
          ))}
        </SelectField>
      </div>
      <Table
        head={[t('broadcasts.email'), t('broadcasts.when'), t('broadcasts.error')]}
        empty={rows.length === 0 ? <Empty>{t('broadcasts.nobody')}</Empty> : undefined}
      >
        {rows.map((row) => (
          <tr key={`${row.email}-${row.message_id ?? ''}`} className="border-b border-slate-100">
            <Cell>
              {row.message_id ? (
                <Link
                  to="/messages/$messageId"
                  params={{ messageId: row.message_id }}
                  className="text-brand-700 hover:underline"
                >
                  {row.email}
                </Link>
              ) : (
                row.email
              )}
            </Cell>
            <Cell>{formatDateTime(row.at)}</Cell>
            <Cell>{row.error ?? ''}</Cell>
          </tr>
        ))}
      </Table>
      {recipients.hasNextPage && (
        <div className="mt-4">
          <Button
            variant="secondary"
            disabled={recipients.isFetchingNextPage}
            onClick={() => void recipients.fetchNextPage()}
          >
            {t('common.loadMore')}
          </Button>
        </div>
      )}
    </Section>
  );
}

function ReportPanel({ broadcast }: { broadcast: Broadcast }) {
  const { t } = useTranslation();
  // O estado entra na chave: ao terminar o envio, o relatório é buscado de novo (senão ficaria o da
  // última consulta durante o envio).
  const key = useWorkspaceKey('broadcast-report', broadcast.id, broadcast.status);
  const live = broadcast.status === 'sending';
  const report = useQuery({
    queryKey: key,
    queryFn: () => api.request<BroadcastReport>('GET', `/v1/broadcasts/${broadcast.id}/report`),
    refetchInterval: live ? 5000 : false,
  });
  const data = report.data;
  if (!data) return <ErrorAlert error={report.error} />;
  const percent = (value: number) =>
    data.funnel.sent > 0
      ? new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 }).format(value / data.funnel.sent)
      : '—';
  return (
    <>
      <Section title={t('broadcasts.report')}>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-7" data-testid="broadcast-funnel">
          {FUNNEL_KEYS.map((key) => (
            <div key={key} className="rounded-md border border-slate-200 bg-white p-3">
              <div className="text-xs uppercase text-slate-500">{t(`broadcasts.funnel.${key}`)}</div>
              <div className="text-2xl font-semibold tabular-nums">{data.funnel[key].toLocaleString('pt-BR')}</div>
              {key !== 'sent' && <div className="text-xs text-slate-500">{percent(data.funnel[key])}</div>}
            </div>
          ))}
        </div>
        <p className="mt-3 text-sm text-slate-600">
          {t('broadcasts.queue', {
            pending: data.queue.pending.toLocaleString('pt-BR'),
            failed: data.queue.failed.toLocaleString('pt-BR'),
            skipped: data.queue.skipped.toLocaleString('pt-BR'),
          })}
        </p>
      </Section>
      {data.variants.length > 1 && (
        <Section title={t('broadcasts.variants')}>
          <Table head={['', ...FUNNEL_KEYS.map((key) => t(`broadcasts.funnel.${key}`))]}>
            {data.variants.map((variant) => (
              <tr key={variant.id} className="border-b border-slate-100">
                <Cell>{t('broadcasts.variant', { label: variant.label })}</Cell>
                {FUNNEL_KEYS.map((key) => (
                  <Cell key={key}>{variant[key].toLocaleString('pt-BR')}</Cell>
                ))}
              </tr>
            ))}
          </Table>
        </Section>
      )}
      <Section title={t('broadcasts.links')}>
        <Table
          head={[t('broadcasts.linkUrl'), t('broadcasts.clicks'), t('broadcasts.uniqueClicks')]}
          empty={data.links.length === 0 ? <Empty>{t('broadcasts.noLinks')}</Empty> : undefined}
        >
          {data.links.map((link) => (
            <tr key={link.url} className="border-b border-slate-100">
              <Cell className="max-w-md truncate">{link.url}</Cell>
              <Cell>{link.clicks.toLocaleString('pt-BR')}</Cell>
              <Cell>{link.unique_clicks.toLocaleString('pt-BR')}</Cell>
            </tr>
          ))}
        </Table>
      </Section>
      <Recipients broadcastId={broadcast.id} />
    </>
  );
}

export function BroadcastPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const { broadcastId = 'new' } = useParams({ strict: false });
  const key = useWorkspaceKey('broadcast', broadcastId);
  const isNew = broadcastId === 'new';
  const broadcast = useQuery({
    queryKey: key,
    enabled: !isNew,
    queryFn: () => api.request<Broadcast>('GET', `/v1/broadcasts/${broadcastId}`),
    refetchInterval: (query) => (query.state.data?.status === 'sending' ? 5000 : false),
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/broadcasts/${broadcastId}`),
    onSuccess: () => navigate({ to: '/broadcasts' }),
  });
  const [formKey, setFormKey] = useState(0);
  const data = broadcast.data;
  const status = data?.status;
  useEffect(() => {
    // O formulário recomeça do que está gravado quando a campanha muda de estado.
    setFormKey((value) => value + 1);
  }, [status]);
  if (!isNew && !data) return <ErrorAlert error={broadcast.error} />;
  const canWrite = can('broadcasts.write');
  return (
    <>
      <PageHeader
        title={data ? data.name : t('broadcasts.new')}
        intro={data ? <Badge tone={TONES[data.status]}>{t(`broadcasts.statuses.${data.status}`)}</Badge> : undefined}
        actions={
          <>
            <Link to="/broadcasts">
              <Button variant="secondary">{t('common.back')}</Button>
            </Link>
            {data && canWrite && !data.started_at && (
              <ConfirmButton
                label={t('broadcasts.remove')}
                busy={remove.isPending}
                onConfirm={() => {
                  remove.mutate();
                }}
              />
            )}
          </>
        }
      />
      <ErrorAlert error={remove.error} />
      <div className="flex flex-col gap-4">
        {data && canWrite && <StateActions broadcast={data} />}
        {data && <AbPanel broadcast={data} />}
        {data?.started_at && <ReportPanel broadcast={data} />}
        <BroadcastForm
          key={`${data?.id ?? 'new'}-${String(formKey)}`}
          broadcast={data}
          readOnly={!canWrite || (data !== undefined && !EDITABLE.includes(data.status))}
        />
      </div>
    </>
  );
}
