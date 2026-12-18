import { Alert, Button, Card, SelectField, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type BillingMode, type Plan, type Tenant, type TenantStatus } from '../api.ts';
import { ErrorAlert, PageHeader, parseReais, TenantStatusBadge } from '../components.tsx';
import { formatDateTime } from '../format.ts';

const STATUSES: TenantStatus[] = ['pending_payment', 'provisioning', 'active', 'suspended', 'canceled', 'deleted'];

export function TenantsPage() {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState({ q: '', status: '' });
  const query = useInfiniteQuery({
    queryKey: ['tenants', search],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (search.q) params.set('q', search.q);
      if (search.status) params.set('status', search.status);
      if (pageParam) params.set('cursor', pageParam);
      return api.request<{ data: Tenant[]; next_cursor: string | null }>('GET', `/api/tenants?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <>
      <PageHeader
        title={t('tenants.title')}
        actions={
          <Link to="/tenants/new">
            <Button>{t('tenants.new')}</Button>
          </Link>
        }
      />
      <form
        className="mb-4 flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          setSearch({ q, status });
        }}
      >
        <TextField
          className="min-w-72 flex-1"
          label={t('common.search')}
          placeholder={t('tenants.searchPlaceholder')}
          value={q}
          onChange={(event) => {
            setQ(event.target.value);
          }}
        />
        <SelectField
          label={t('tenants.columns.status')}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value);
          }}
        >
          <option value="">{t('tenants.allStatuses')}</option>
          {STATUSES.map((value) => (
            <option key={value} value={value}>
              {t(`status.${value}`)}
            </option>
          ))}
        </SelectField>
        <Button type="submit">{t('common.search')}</Button>
      </form>
      <ErrorAlert error={query.error} />
      {rows.length === 0 && query.isSuccess && <p className="text-slate-500">{t('tenants.empty')}</p>}
      {rows.length > 0 && (
        <table className="w-full rounded-lg border bg-white text-left text-sm">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="p-3">{t('tenants.columns.name')}</th>
              <th className="p-3">{t('tenants.columns.slug')}</th>
              <th className="p-3">{t('tenants.columns.plan')}</th>
              <th className="p-3">{t('tenants.columns.status')}</th>
              <th className="p-3">{t('tenants.columns.created')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((tenant) => (
              <tr key={tenant.id} className="border-t hover:bg-slate-50">
                <td className="p-3">
                  <Link to="/tenants/$tenantId" params={{ tenantId: tenant.id }} className="font-medium text-brand-700">
                    {tenant.display_name}
                  </Link>
                  <div className="text-xs text-slate-500">{tenant.legal_name}</div>
                </td>
                <td className="p-3 font-mono">{tenant.slug}</td>
                <td className="p-3">{tenant.plan_name}</td>
                <td className="p-3">
                  <TenantStatusBadge status={tenant.status} />
                </td>
                <td className="p-3">{formatDateTime(tenant.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {query.hasNextPage && (
        <Button className="mt-4" variant="secondary" onClick={() => void query.fetchNextPage()}>
          {t('tenants.loadMore')}
        </Button>
      )}
    </>
  );
}

const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');

const EMPTY_FORM = {
  slug: '',
  legal_name: '',
  display_name: '',
  document: '',
  municipal_registration: '',
  postal_code: '',
  street: '',
  number: '',
  complement: '',
  district: '',
  city: '',
  state: 'SP',
  contact_name: '',
  contact_email: '',
  billing_email: '',
  phone: '',
  plan_id: '',
  billing_cycle: 'monthly',
  mode: 'standard' as BillingMode,
  custom_price: '',
  discount_kind: 'percent',
  discount_value: '',
  discount_months: '',
  courtesy_ends: '',
  courtesy_end_action: 'suspend',
  billing_reason: '',
};

function billingPayload(form: typeof EMPTY_FORM) {
  switch (form.mode) {
    case 'standard':
      return { mode: 'standard' };
    case 'custom_price':
      return { mode: 'custom_price', custom_price_cents: parseReais(form.custom_price) };
    case 'discount':
      return {
        mode: 'discount',
        discount: {
          kind: form.discount_kind,
          // Percentual em pontos-base (15% = 1500); valor fixo em centavos.
          value:
            form.discount_kind === 'percent'
              ? Math.round(Number.parseFloat(form.discount_value.replace(',', '.')) * 100)
              : parseReais(form.discount_value),
          months: form.discount_months ? Number.parseInt(form.discount_months, 10) : null,
        },
      };
    case 'courtesy':
      return {
        mode: 'courtesy',
        ends_at: form.courtesy_ends ? new Date(`${form.courtesy_ends}T23:59:59-03:00`).toISOString() : null,
        end_action: form.courtesy_end_action,
      };
  }
}

export function NewTenantPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [form, setForm] = useState(EMPTY_FORM);
  const plans = useQuery({
    queryKey: ['plans', false],
    queryFn: () => api.request<{ data: Plan[] }>('GET', '/api/plans'),
  });
  const slug = useQuery({
    queryKey: ['slug', form.slug],
    enabled: form.slug.length >= 3,
    queryFn: () =>
      api.request<{ available: boolean; reason?: string }>('GET', `/api/tenant-slugs/${encodeURIComponent(form.slug)}`),
  });
  const create = useMutation({
    mutationFn: () =>
      api.request<Tenant>('POST', '/api/tenants', {
        slug: form.slug,
        legal_name: form.legal_name,
        display_name: form.display_name,
        document: form.document,
        ...(form.municipal_registration && { municipal_registration: form.municipal_registration }),
        address: {
          postal_code: form.postal_code,
          street: form.street,
          number: form.number,
          ...(form.complement && { complement: form.complement }),
          district: form.district,
          city: form.city,
          state: form.state,
        },
        contact_name: form.contact_name,
        contact_email: form.contact_email,
        billing_email: form.billing_email,
        ...(form.phone && { phone: form.phone }),
        plan_id: form.plan_id || plans.data?.data[0]?.id,
        billing_cycle: form.billing_cycle,
        billing: billingPayload(form),
        ...(form.billing_reason && { billing_reason: form.billing_reason }),
      }),
    onSuccess: (tenant) => navigate({ to: '/tenants/$tenantId', params: { tenantId: tenant.id } }),
  });

  const bind = (key: keyof typeof EMPTY_FORM) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => {
      setForm({ ...form, [key]: event.target.value });
    },
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <>
      <PageHeader title={t('tenantForm.title')} />
      <form className="flex max-w-3xl flex-col gap-6" onSubmit={submit}>
        <Card className="grid gap-4 md:grid-cols-2">
          <h2 className="font-semibold md:col-span-2">{t('tenantForm.company')}</h2>
          <TextField label={t('tenantForm.legalName')} required {...bind('legal_name')} />
          <TextField label={t('tenantForm.displayName')} required {...bind('display_name')} />
          <TextField label={t('tenantForm.document')} required {...bind('document')} />
          <TextField label={t('tenantForm.municipalRegistration')} {...bind('municipal_registration')} />
        </Card>
        <Card className="grid gap-4 md:grid-cols-3">
          <h2 className="font-semibold md:col-span-3">{t('tenantForm.address')}</h2>
          <TextField label={t('tenantForm.postalCode')} required inputMode="numeric" {...bind('postal_code')} />
          <TextField className="md:col-span-2" label={t('tenantForm.street')} required {...bind('street')} />
          <TextField label={t('tenantForm.number')} required {...bind('number')} />
          <TextField label={t('tenantForm.complement')} {...bind('complement')} />
          <TextField label={t('tenantForm.district')} required {...bind('district')} />
          <TextField className="md:col-span-2" label={t('tenantForm.city')} required {...bind('city')} />
          <SelectField label={t('tenantForm.state')} {...bind('state')}>
            {UFS.map((uf) => (
              <option key={uf}>{uf}</option>
            ))}
          </SelectField>
        </Card>
        <Card className="grid gap-4 md:grid-cols-2">
          <h2 className="font-semibold md:col-span-2">{t('tenantForm.contact')}</h2>
          <TextField label={t('tenantForm.contactName')} required {...bind('contact_name')} />
          <TextField label={t('tenantForm.contactEmail')} type="email" required {...bind('contact_email')} />
          <TextField label={t('tenantForm.billingEmail')} type="email" required {...bind('billing_email')} />
          <TextField label={t('tenantForm.phone')} type="tel" {...bind('phone')} />
        </Card>
        <Card className="grid gap-4 md:grid-cols-2">
          <h2 className="font-semibold md:col-span-2">{t('tenantForm.subscription')}</h2>
          <TextField
            label={t('tenantForm.slug')}
            required
            hint={slug.data?.available ? t('tenantForm.slugAvailable') : t('tenantForm.slugHint')}
            error={slug.data && !slug.data.available ? slug.data.reason : undefined}
            {...bind('slug')}
          />
          <SelectField label={t('tenantForm.plan')} required {...bind('plan_id')}>
            {plans.data?.data.map((plan) => (
              <option key={plan.id} value={plan.id}>
                {plan.name}
              </option>
            ))}
          </SelectField>
          <SelectField label={t('tenantForm.cycle')} {...bind('billing_cycle')}>
            <option value="monthly">{t('tenantForm.monthly')}</option>
            <option value="yearly">{t('tenantForm.yearly')}</option>
          </SelectField>
          <SelectField label={t('tenantForm.billingMode')} {...bind('mode')}>
            {(['standard', 'custom_price', 'discount', 'courtesy'] as const).map((mode) => (
              <option key={mode} value={mode}>
                {t(`billingMode.${mode}`)}
              </option>
            ))}
          </SelectField>
          {form.mode === 'custom_price' && (
            <TextField label={t('tenantForm.customPrice')} required inputMode="decimal" {...bind('custom_price')} />
          )}
          {form.mode === 'discount' && (
            <>
              <SelectField label={t('tenantForm.discountKind')} {...bind('discount_kind')}>
                <option value="percent">{t('tenantForm.percent')}</option>
                <option value="fixed">{t('tenantForm.fixed')}</option>
              </SelectField>
              <TextField
                label={t('tenantForm.discountValue')}
                required
                inputMode="decimal"
                {...bind('discount_value')}
              />
              <TextField label={t('tenantForm.discountMonths')} type="number" min={1} {...bind('discount_months')} />
            </>
          )}
          {form.mode === 'courtesy' && (
            <>
              <TextField label={t('tenantForm.courtesyEnds')} type="date" {...bind('courtesy_ends')} />
              <SelectField label={t('tenantForm.courtesyEndAction')} {...bind('courtesy_end_action')}>
                <option value="suspend">{t('tenantForm.endSuspend')}</option>
                <option value="convert">{t('tenantForm.endConvert')}</option>
              </SelectField>
              <Alert tone="info" className="md:col-span-2">
                {t('tenantForm.courtesyNotice')}
              </Alert>
            </>
          )}
          {form.mode !== 'standard' && (
            <TextField
              className="md:col-span-2"
              label={t('tenantForm.billingReason')}
              hint={t('common.reasonHint')}
              required
              {...bind('billing_reason')}
            />
          )}
        </Card>
        <ErrorAlert error={create.error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={create.isPending}>
            {t('tenantForm.submit')}
          </Button>
          <Link to="/tenants">
            <Button>{t('common.cancel')}</Button>
          </Link>
        </div>
      </form>
    </>
  );
}
