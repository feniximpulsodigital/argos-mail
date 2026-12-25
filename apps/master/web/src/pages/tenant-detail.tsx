import { Badge, Button, SelectField, TextAreaField, TextField } from '@argos/ui';
import { TenantEngineSection } from './engine-versions.tsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type BillingMode, type Run, type TenantDetail, type TenantStatus } from '../api.ts';
import {
  ActionWithReason,
  ErrorAlert,
  PageHeader,
  parseReais,
  RunStatusBadge,
  Section,
  TenantStatusBadge,
} from '../components.tsx';
import { formatBRL, formatDateTime, formatDocument } from '../format.ts';
import { TenantBilling } from './tenant-billing.tsx';
import { TenantAiSection } from './ai.tsx';
import { TenantSending } from './tenant-sending.tsx';

function BillingSummary({ tenant }: { tenant: TenantDetail }) {
  const { t } = useTranslation();
  const { billing } = tenant;
  let detail = '';
  if (billing.mode === 'custom_price' && billing.custom_price_cents !== null)
    detail = formatBRL(billing.custom_price_cents);
  if (billing.mode === 'discount' && billing.discount) {
    const value =
      billing.discount.kind === 'percent'
        ? `${(billing.discount.value / 100).toString()}%`
        : formatBRL(billing.discount.value);
    const months =
      billing.discount.months === null
        ? t('tenantDetail.forever')
        : t('tenantDetail.monthsCount', { count: billing.discount.months });
    detail = t('tenantDetail.discountLabel', { value, months });
  }
  if (billing.mode === 'courtesy') {
    detail = billing.courtesy_ends_at
      ? t('tenantDetail.courtesyUntil', { date: formatDateTime(billing.courtesy_ends_at) })
      : t('tenantDetail.courtesyOpen');
  }
  return (
    <p>
      <Badge>{t(`billingMode.${billing.mode}`)}</Badge> {detail}
    </p>
  );
}

function ChangeBillingForm({ tenantId, onDone }: { tenantId: string; onDone: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<BillingMode>('standard');
  const [value, setValue] = useState('');
  const [months, setMonths] = useState('');
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => {
      const billing =
        mode === 'custom_price'
          ? { mode, custom_price_cents: parseReais(value) }
          : mode === 'discount'
            ? {
                mode,
                discount: {
                  kind: 'percent',
                  value: Math.round(Number.parseFloat(value.replace(',', '.')) * 100),
                  months: months ? Number.parseInt(months, 10) : null,
                },
              }
            : mode === 'courtesy'
              ? { mode, ends_at: null, end_action: 'suspend' }
              : { mode };
      return api.request('PUT', `/api/tenants/${tenantId}/billing`, { billing, reason });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });
      onDone();
    },
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    mutation.mutate();
  }
  return (
    <form className="mt-3 grid gap-3 md:grid-cols-2" onSubmit={submit}>
      <SelectField
        label={t('tenantForm.billingMode')}
        value={mode}
        onChange={(event) => {
          setMode(event.target.value as BillingMode);
        }}
      >
        {(['standard', 'custom_price', 'discount', 'courtesy'] as const).map((option) => (
          <option key={option} value={option}>
            {t(`billingMode.${option}`)}
          </option>
        ))}
      </SelectField>
      {(mode === 'custom_price' || mode === 'discount') && (
        <TextField
          label={mode === 'custom_price' ? t('tenantForm.customPrice') : t('tenantForm.discountValue')}
          required
          inputMode="decimal"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      )}
      {mode === 'discount' && (
        <TextField
          label={t('tenantForm.discountMonths')}
          type="number"
          min={1}
          value={months}
          onChange={(event) => {
            setMonths(event.target.value);
          }}
        />
      )}
      <TextField
        className="md:col-span-2"
        label={t('common.reason')}
        hint={t('common.reasonHint')}
        required
        value={reason}
        onChange={(event) => {
          setReason(event.target.value);
        }}
      />
      <div className="md:col-span-2">
        <ErrorAlert error={mutation.error} />
      </div>
      <div className="flex gap-2">
        <Button type="submit" disabled={mutation.isPending}>
          {t('common.save')}
        </Button>
        <Button onClick={onDone}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}

export function TenantDetailPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { tenantId = '' } = useParams({ strict: false });
  const [editingBilling, setEditingBilling] = useState(false);
  const [note, setNote] = useState('');

  const tenant = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => api.request<TenantDetail>('GET', `/api/tenants/${tenantId}`),
    refetchInterval: (query) => (query.state.data?.status === 'provisioning' ? 3000 : false),
  });
  const runs = useQuery({
    queryKey: ['tenant', tenantId, 'runs'],
    queryFn: () => api.request<{ data: Run[] }>('GET', `/api/tenants/${tenantId}/provisioning-runs`),
    refetchInterval: (query) =>
      query.state.data?.data.some((run) => run.status === 'running' || run.status === 'pending') ? 3000 : false,
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });

  const transition = useMutation({
    mutationFn: ({ to, reason }: { to: TenantStatus; reason: string }) =>
      api.request('POST', `/api/tenants/${tenantId}/transitions`, { to, reason }),
    onSuccess: invalidate,
  });
  const reprovision = useMutation({
    mutationFn: () => api.request<Run>('POST', `/api/tenants/${tenantId}/provisioning-runs`),
    onSuccess: (run) => navigate({ to: '/provisioning-runs/$runId', params: { runId: run.id } }),
  });
  const support = useMutation({
    mutationFn: (reason: string) =>
      api.request<{ login_url: string; expires_at: string }>('POST', `/api/tenants/${tenantId}/support-sessions`, {
        reason,
      }),
    onSuccess: invalidate,
  });
  const addNote = useMutation({
    mutationFn: () => api.request('POST', `/api/tenants/${tenantId}/notes`, { text: note }),
    onSuccess: async () => {
      setNote('');
      await invalidate();
    },
  });

  if (!tenant.data) return <ErrorAlert error={tenant.error} />;
  const data = tenant.data;

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {data.display_name} <TenantStatusBadge status={data.status} />
          </span>
        }
        actions={
          <Link to="/tenants">
            <Button>{t('common.back')}</Button>
          </Link>
        }
      />
      <ErrorAlert error={transition.error ?? reprovision.error ?? addNote.error ?? support.error} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Section title={t('tenantDetail.data')}>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-slate-500">{t('tenantForm.legalName')}</dt>
            <dd>{data.legal_name}</dd>
            <dt className="text-slate-500">{t('tenantForm.document')}</dt>
            <dd className="font-mono">{formatDocument(data.document)}</dd>
            <dt className="text-slate-500">{t('tenantForm.slug')}</dt>
            <dd className="font-mono">{data.slug}</dd>
            <dt className="text-slate-500">{t('tenantForm.plan')}</dt>
            <dd>
              {data.plan.name} · {t(data.billing_cycle === 'monthly' ? 'tenantForm.monthly' : 'tenantForm.yearly')}
            </dd>
            <dt className="text-slate-500">{t('tenantForm.contactName')}</dt>
            <dd>
              {data.contact_name} · {data.contact_email}
            </dd>
            <dt className="text-slate-500">{t('tenantForm.billingEmail')}</dt>
            <dd>{data.billing_email}</dd>
            <dt className="text-slate-500">{t('tenantForm.address')}</dt>
            <dd>
              {data.address.street}, {data.address.number}
              {data.address.complement ? ` — ${data.address.complement}` : ''} · {data.address.district} ·{' '}
              {data.address.city}/{data.address.state} · {data.address.postal_code}
            </dd>
          </dl>
        </Section>

        <Section title={t('tenantDetail.silo')}>
          {data.silo ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-slate-500">{t('tenantDetail.console')}</dt>
              <dd>
                {data.silo.public_url ? (
                  <a href={data.silo.public_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                    {data.silo.public_url}
                  </a>
                ) : (
                  '—'
                )}
              </dd>
              <dt className="text-slate-500">{t('tenantDetail.engineVersion')}</dt>
              <dd>{data.silo.engine_version ?? '—'}</dd>
              <dt className="text-slate-500">{t('tenantDetail.health')}</dt>
              <dd>
                {data.silo.last_health_ok === null ? (
                  <Badge>{t('tenantDetail.unknown')}</Badge>
                ) : (
                  <Badge tone={data.silo.last_health_ok ? 'success' : 'error'}>
                    {data.silo.last_health_ok ? t('tenantDetail.healthy') : t('tenantDetail.unhealthy')}
                  </Badge>
                )}{' '}
                <span className="text-xs text-slate-500">{formatDateTime(data.silo.last_health_at)}</span>
              </dd>
              <dt className="text-slate-500">{t('tenantDetail.lastHeartbeat')}</dt>
              <dd>{formatDateTime(data.silo.last_heartbeat_at)}</dd>
            </dl>
          ) : (
            <p className="text-sm text-slate-500">{t('tenantDetail.noSilo')}</p>
          )}
          {data.silo && (data.status === 'active' || data.status === 'suspended') && (
            <div className="mt-3 flex flex-col gap-2">
              <p className="text-xs text-slate-500">{t('tenantDetail.supportHint')}</p>
              <ActionWithReason
                label={t('tenantDetail.supportEnter')}
                busy={support.isPending}
                onConfirm={(reason) => {
                  support.mutate(reason);
                }}
              />
              {support.data && (
                <a
                  href={support.data.login_url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-sm text-brand-700 underline"
                >
                  {t('tenantDetail.supportOpen', { time: formatDateTime(support.data.expires_at) })}
                </a>
              )}
            </div>
          )}
        </Section>

        {data.silo && <TenantSending tenantId={data.id} />}
        {data.silo && <TenantAiSection tenantId={data.id} />}
        {data.silo && (
          <TenantEngineSection tenantId={data.id} image={data.silo.engine_image} version={data.silo.engine_version} />
        )}

        <Section
          title={t('tenantDetail.provisioning')}
          actions={
            (data.status === 'active' || data.status === 'provisioning') && (
              <Button
                variant="secondary"
                disabled={reprovision.isPending}
                onClick={() => {
                  reprovision.mutate();
                }}
              >
                {t('tenantDetail.reprovision')}
              </Button>
            )
          }
        >
          {runs.data?.data.length === 0 && <p className="text-sm text-slate-500">{t('tenantDetail.noRuns')}</p>}
          <ul className="flex flex-col gap-2 text-sm">
            {runs.data?.data.map((run) => (
              <li key={run.id} className="flex items-center justify-between gap-2">
                <Link to="/provisioning-runs/$runId" params={{ runId: run.id }} className="text-brand-700 underline">
                  {formatDateTime(run.created_at)}
                </Link>
                <RunStatusBadge status={run.status} />
              </li>
            ))}
          </ul>
        </Section>

        <Section
          title={t('tenantDetail.billing')}
          actions={
            !editingBilling && (
              <Button
                variant="secondary"
                onClick={() => {
                  setEditingBilling(true);
                }}
              >
                {t('tenantDetail.changeBilling')}
              </Button>
            )
          }
        >
          <BillingSummary tenant={data} />
          {editingBilling && (
            <ChangeBillingForm
              tenantId={tenantId}
              onDone={() => {
                setEditingBilling(false);
              }}
            />
          )}
        </Section>

        <TenantBilling tenant={data} />

        <Section title={t('tenantDetail.lifecycle')}>
          {data.allowed_transitions.length === 0 && (
            <p className="text-sm text-slate-500">{t('tenantDetail.noTransitions')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            {data.allowed_transitions.map((to) => (
              <ActionWithReason
                key={to}
                label={t(`transition.${to}`)}
                variant={to === 'deleted' || to === 'canceled' || to === 'suspended' ? 'danger' : 'primary'}
                busy={transition.isPending}
                onConfirm={(reason) => {
                  transition.mutate({ to, reason });
                }}
              />
            ))}
          </div>
        </Section>

        <Section title={t('tenantDetail.history')}>
          <form
            className="mb-4 flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              addNote.mutate();
            }}
          >
            <TextAreaField
              label={t('tenantDetail.addNote')}
              rows={2}
              required
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
              }}
            />
            <Button type="submit" variant="secondary" disabled={addNote.isPending || note.trim() === ''}>
              {t('common.save')}
            </Button>
          </form>
          <ol className="flex flex-col gap-3 text-sm">
            {data.events.map((event) => (
              <li key={event.id} className="border-l-2 border-slate-200 pl-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <Badge>{t(`eventKind.${event.kind}`)}</Badge>
                  {formatDateTime(event.created_at)} · {event.actor}
                </div>
                {event.to_status && (
                  <p>
                    {event.from_status ? `${t(`status.${event.from_status}`)} → ` : ''}
                    {t(`status.${event.to_status}`)}
                  </p>
                )}
                <p className="whitespace-pre-wrap">{event.reason}</p>
              </li>
            ))}
          </ol>
        </Section>
      </div>
    </>
  );
}
