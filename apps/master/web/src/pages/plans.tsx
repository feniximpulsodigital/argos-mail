import { Alert, Badge, Button, Card, SelectField, TextAreaField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Plan, type PlanFeatures, type PlanLimits, type PriceMigrations } from '../api.ts';
import { centsToInput, ErrorAlert, PageHeader, parseOptionalInt, parseReais, Section } from '../components.tsx';
import { formatBRL, formatDate, formatLimit } from '../format.ts';

const LIMIT_KEYS = [
  'contacts',
  'emails_per_month',
  'workspaces',
  'members',
  'active_automations',
  'sending_domains',
  'webhook_endpoints',
  'message_retention_days',
  'file_storage_mb',
] as const satisfies readonly (keyof PlanLimits)[];

const FEATURE_KEYS = [
  'ab_testing',
  'custom_console_domain',
  'white_label',
  'priority_support',
  'powered_by_badge',
  'ai_enabled',
] as const satisfies readonly (keyof PlanFeatures)[];

export function PlansPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [showArchived, setShowArchived] = useState(false);
  const query = useQuery({
    queryKey: ['plans', showArchived],
    queryFn: () => api.request<{ data: Plan[] }>('GET', `/api/plans?include_archived=${String(showArchived)}`),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['plans'] });
  const action = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: 'duplicate' | 'archive' | 'unarchive' }) =>
      api.request('POST', `/api/plans/${id}/${kind}`),
    onSuccess: invalidate,
  });
  const reorder = useMutation({
    mutationFn: (ids: string[]) => api.request('PUT', '/api/plan-order', { plan_ids: ids }),
    onSuccess: invalidate,
  });
  const plans = query.data?.data ?? [];

  function move(index: number, delta: number) {
    const ids = plans.map((plan) => plan.id);
    const [moved] = ids.splice(index, 1);
    if (moved === undefined) return;
    ids.splice(index + delta, 0, moved);
    reorder.mutate(ids);
  }

  return (
    <>
      <PageHeader
        title={t('plans.title')}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setShowArchived(!showArchived);
              }}
            >
              {t('plans.showArchived')}
            </Button>
            <Link to="/plans/new">
              <Button>{t('plans.new')}</Button>
            </Link>
          </>
        }
      />
      <ErrorAlert error={query.error ?? action.error ?? reorder.error} />
      <div className="grid gap-4 lg:grid-cols-3">
        {plans.map((plan, index) => (
          <Card key={plan.id} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              {plan.highlighted && <Badge tone="info">{t('plans.highlighted')}</Badge>}
              {plan.visibility === 'private' && <Badge>{t('plans.private')}</Badge>}
              {plan.status === 'archived' && <Badge tone="warning">{t('plans.archived')}</Badge>}
            </div>
            <p className="text-sm text-slate-600">{plan.description}</p>
            <p>
              <strong>{t('plans.monthly', { price: formatBRL(plan.price.monthly_cents) })}</strong>
              <span className="text-sm text-slate-500">
                {' · '}
                {t('plans.yearly', { price: formatBRL(plan.price.yearly_cents) })} ·{' '}
                {t('plans.version', { version: plan.price.version })}
              </span>
            </p>
            <ul className="grid grid-cols-2 gap-1 text-xs text-slate-600">
              {LIMIT_KEYS.map((key) => (
                <li key={key}>
                  {t(`planForm.limit.${key}`)}: <strong>{formatLimit(plan.limits[key])}</strong>
                </li>
              ))}
            </ul>
            <p className="text-xs text-slate-500">{t('plans.tenantsCount', { count: plan.active_tenants })}</p>
            <div className="mt-auto flex flex-wrap gap-2">
              <Link to="/plans/$planId" params={{ planId: plan.id }}>
                <Button variant="secondary">{t('plans.edit')}</Button>
              </Link>
              <Button
                variant="secondary"
                onClick={() => {
                  action.mutate({ id: plan.id, kind: 'duplicate' });
                }}
              >
                {t('plans.duplicate')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  action.mutate({ id: plan.id, kind: plan.status === 'archived' ? 'unarchive' : 'archive' });
                }}
              >
                {plan.status === 'archived' ? t('plans.unarchive') : t('plans.archive')}
              </Button>
              <Button
                variant="secondary"
                disabled={index === 0}
                aria-label={t('plans.moveUp')}
                onClick={() => {
                  move(index, -1);
                }}
              >
                ↑
              </Button>
              <Button
                variant="secondary"
                disabled={index === plans.length - 1}
                aria-label={t('plans.moveDown')}
                onClick={() => {
                  move(index, 1);
                }}
              >
                ↓
              </Button>
            </div>
          </Card>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Formulário (criar e editar)

interface PlanFormState {
  slug: string;
  name: string;
  description: string;
  benefits: string;
  visibility: 'public' | 'private';
  highlighted: boolean;
  trial_days: string;
  monthly: string;
  yearly: string;
  limits: Record<keyof PlanLimits, string>;
  features: PlanFeatures;
  overage_enabled: boolean;
  per_emails: string;
  per_contacts: string;
  engine_cpu: string;
  engine_memory: string;
  database_cpu: string;
  database_memory: string;
  sending_rate: string;
}

function toForm(plan: Plan | undefined): PlanFormState {
  const limits = Object.fromEntries(
    LIMIT_KEYS.map((key) => {
      const value = plan?.limits[key];
      return [key, value === null || value === undefined ? '' : String(value)];
    }),
  ) as Record<keyof PlanLimits, string>;
  if (!plan) limits.message_retention_days = '30';
  return {
    slug: plan?.slug ?? '',
    name: plan?.name ?? '',
    description: plan?.description ?? '',
    benefits: plan?.benefits.join('\n') ?? '',
    visibility: plan?.visibility ?? 'public',
    highlighted: plan?.highlighted ?? false,
    trial_days: String(plan?.trial_days ?? 0),
    monthly: plan ? centsToInput(plan.price.monthly_cents) : '',
    yearly: plan ? centsToInput(plan.price.yearly_cents) : '',
    limits,
    features: plan?.features ?? {
      ab_testing: false,
      custom_console_domain: false,
      white_label: false,
      priority_support: false,
      powered_by_badge: true,
      ai_enabled: true,
    },
    overage_enabled: plan?.overage.enabled ?? true,
    per_emails: centsToInput(plan?.overage.per_thousand_emails_cents ?? 300),
    per_contacts: centsToInput(plan?.overage.per_thousand_contacts_cents ?? 2000),
    engine_cpu: String(plan?.resources.engine.cpu ?? 0.5),
    engine_memory: String(plan?.resources.engine.memory_mb ?? 512),
    database_cpu: String(plan?.resources.database.cpu ?? 0.5),
    database_memory: String(plan?.resources.database.memory_mb ?? 512),
    sending_rate: String(plan?.sending_rate_per_second ?? 5),
  };
}

function toPayload(form: PlanFormState) {
  const limits = Object.fromEntries(LIMIT_KEYS.map((key) => [key, parseOptionalInt(form.limits[key])]));
  return {
    slug: form.slug,
    name: form.name,
    description: form.description,
    benefits: form.benefits
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    visibility: form.visibility,
    highlighted: form.highlighted,
    trial_days: Number.parseInt(form.trial_days || '0', 10),
    limits,
    features: form.features,
    overage: {
      enabled: form.overage_enabled,
      per_thousand_emails_cents: parseReais(form.per_emails),
      per_thousand_contacts_cents: parseReais(form.per_contacts),
    },
    resources: {
      engine: { cpu: Number(form.engine_cpu), memory_mb: Number.parseInt(form.engine_memory, 10) },
      database: { cpu: Number(form.database_cpu), memory_mb: Number.parseInt(form.database_memory, 10) },
    },
    sending_rate_per_second: Number.parseInt(form.sending_rate, 10),
  };
}

function Checkbox({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        className="h-4 w-4"
        checked={checked}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
      />
      {label}
    </label>
  );
}

function PriceForm({ plan }: { plan: Plan }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [monthly, setMonthly] = useState(centsToInput(plan.price.monthly_cents));
  const [yearly, setYearly] = useState(centsToInput(plan.price.yearly_cents));
  const mutation = useMutation({
    mutationFn: () =>
      api.request('PUT', `/api/plans/${plan.id}/price`, {
        monthly_cents: parseReais(monthly),
        yearly_cents: parseReais(yearly),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['plans'] }),
  });
  return (
    <Section title={t('plans.changePrice')}>
      <form
        className="grid gap-3 md:grid-cols-3"
        onSubmit={(event) => {
          event.preventDefault();
          mutation.mutate();
        }}
      >
        <Alert tone="info" className="md:col-span-3">
          {t('plans.priceNotice')} ({t('plans.version', { version: plan.price.version })})
        </Alert>
        <TextField
          label={t('planForm.monthly')}
          inputMode="decimal"
          value={monthly}
          onChange={(event) => {
            setMonthly(event.target.value);
          }}
        />
        <TextField
          label={t('planForm.yearly')}
          inputMode="decimal"
          value={yearly}
          onChange={(event) => {
            setYearly(event.target.value);
          }}
        />
        <div className="flex items-end">
          <Button type="submit" disabled={mutation.isPending}>
            {t('plans.changePrice')}
          </Button>
        </div>
        <div className="md:col-span-3">
          <ErrorAlert error={mutation.error} />
          {mutation.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
        </div>
      </form>
    </Section>
  );
}

/** "Migrar assinantes" (seção 3.6): leva quem está numa versão antiga para o preço atual, com aviso. */
function PriceMigrationSection({ plan }: { plan: Plan }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [noticeDays, setNoticeDays] = useState('30');
  const key = ['plans', 'price-migrations', plan.id];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.request<PriceMigrations>('GET', `/api/plans/${plan.id}/price-migrations`),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const schedule = useMutation({
    mutationFn: () =>
      api.request('POST', `/api/plans/${plan.id}/price-migrations`, {
        notice_days: Number.parseInt(noticeDays, 10),
      }),
    onSuccess: refresh,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/api/price-migrations/${id}`),
    onSuccess: refresh,
  });
  const data = query.data;
  if (!data) return <ErrorAlert error={query.error} />;
  const pending = data.data.some((m) => m.status === 'scheduled');
  return (
    <Section title={t('plans.migrate')}>
      <div className="flex flex-col gap-3">
        {data.preview.affected === 0 ? (
          <p className="text-sm text-slate-600">{t('plans.migrateNone')}</p>
        ) : (
          <>
            <Alert tone="info">
              {t('plans.migrateIntro', { count: data.preview.affected, version: data.preview.to_version })}
            </Alert>
            {!pending && (
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  schedule.mutate();
                }}
              >
                <TextField
                  label={t('plans.noticeDays')}
                  inputMode="numeric"
                  value={noticeDays}
                  onChange={(event) => {
                    setNoticeDays(event.target.value);
                  }}
                />
                <Button type="submit" disabled={schedule.isPending}>
                  {t('plans.schedule')}
                </Button>
              </form>
            )}
          </>
        )}
        <ErrorAlert error={schedule.error ?? cancel.error} />
        {data.data.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm">
            {data.data.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-3">
                <span>
                  {t('plans.migrationRow', {
                    version: m.to_version,
                    date: formatDate(m.effective_on),
                    status: t(`plans.migrationStatus.${m.status}`),
                    notified: m.notified_count,
                    applied: m.applied_count,
                    failed: m.failed_count,
                  })}
                </span>
                {m.status === 'scheduled' && (
                  <Button
                    variant="secondary"
                    disabled={cancel.isPending}
                    onClick={() => {
                      cancel.mutate(m.id);
                    }}
                  >
                    {t('plans.cancelMigration')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

export function PlanFormPage() {
  const { planId } = useParams({ strict: false });
  const query = useQuery({
    queryKey: ['plans', 'detail', planId],
    enabled: planId !== undefined,
    queryFn: () => api.request<Plan>('GET', `/api/plans/${planId ?? ''}`),
  });
  if (planId !== undefined && !query.data) return <ErrorAlert error={query.error} />;
  return <PlanForm key={query.data?.id ?? 'new'} plan={query.data} />;
}

function PlanForm({ plan }: { plan: Plan | undefined }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => toForm(plan));
  const save = useMutation({
    mutationFn: () => {
      const payload = toPayload(form);
      return plan
        ? api.request<Plan>('PATCH', `/api/plans/${plan.id}`, payload)
        : api.request<Plan>('POST', '/api/plans', {
            ...payload,
            monthly_cents: parseReais(form.monthly),
            yearly_cents: parseReais(form.yearly),
          });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['plans'] });
      await navigate({ to: '/plans' });
    },
  });
  const text = (key: Exclude<keyof PlanFormState, 'limits' | 'features' | 'highlighted' | 'overage_enabled'>) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => {
      setForm({ ...form, [key]: event.target.value });
    },
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <>
      <PageHeader title={plan ? `${t('planForm.titleEdit')}: ${plan.name}` : t('planForm.titleNew')} />
      <div className="flex max-w-4xl flex-col gap-6">
        {plan && <PriceForm plan={plan} />}
        {plan && <PriceMigrationSection plan={plan} />}
        <form className="flex flex-col gap-6" onSubmit={submit}>
          <Section title={t('planForm.identity')}>
            <div className="grid gap-4 md:grid-cols-2">
              <TextField label={t('planForm.name')} required {...text('name')} />
              <TextField label={t('planForm.slug')} required pattern="[a-z0-9]+(-[a-z0-9]+)*" {...text('slug')} />
              <TextAreaField
                className="md:col-span-2"
                label={t('planForm.description')}
                rows={2}
                {...text('description')}
              />
              <TextAreaField className="md:col-span-2" label={t('planForm.benefits')} rows={4} {...text('benefits')} />
              <SelectField label={t('planForm.visibility')} {...text('visibility')}>
                <option value="public">{t('planForm.public')}</option>
                <option value="private">{t('planForm.private')}</option>
              </SelectField>
              <TextField label={t('planForm.trialDays')} type="number" min={0} max={90} {...text('trial_days')} />
              <Checkbox
                label={t('planForm.highlighted')}
                checked={form.highlighted}
                onChange={(value) => {
                  setForm({ ...form, highlighted: value });
                }}
              />
            </div>
          </Section>
          {!plan && (
            <Section title={t('planForm.prices')}>
              <div className="grid gap-4 md:grid-cols-2">
                <TextField label={t('planForm.monthly')} required inputMode="decimal" {...text('monthly')} />
                <TextField label={t('planForm.yearly')} required inputMode="decimal" {...text('yearly')} />
              </div>
            </Section>
          )}
          <Section title={t('planForm.limits')}>
            <p className="mb-3 text-xs text-slate-500">{t('common.unlimitedHint')}</p>
            <div className="grid gap-4 md:grid-cols-3">
              {LIMIT_KEYS.map((key) => (
                <TextField
                  key={key}
                  label={t(`planForm.limit.${key}`)}
                  type="number"
                  min={key === 'message_retention_days' ? 1 : 0}
                  required={key === 'message_retention_days'}
                  value={form.limits[key]}
                  onChange={(event) => {
                    setForm({ ...form, limits: { ...form.limits, [key]: event.target.value } });
                  }}
                />
              ))}
            </div>
          </Section>
          <Section title={t('planForm.features')}>
            <div className="grid gap-2 md:grid-cols-2">
              {FEATURE_KEYS.map((key) => (
                <Checkbox
                  key={key}
                  label={t(`planForm.feature.${key}`)}
                  checked={form.features[key]}
                  onChange={(value) => {
                    setForm({ ...form, features: { ...form.features, [key]: value } });
                  }}
                />
              ))}
            </div>
          </Section>
          <Section title={t('planForm.overage')}>
            <div className="grid gap-4 md:grid-cols-2">
              <Checkbox
                label={t('planForm.overageEnabled')}
                checked={form.overage_enabled}
                onChange={(value) => {
                  setForm({ ...form, overage_enabled: value });
                }}
              />
              <span />
              <TextField label={t('planForm.perThousandEmails')} inputMode="decimal" {...text('per_emails')} />
              <TextField label={t('planForm.perThousandContacts')} inputMode="decimal" {...text('per_contacts')} />
            </div>
          </Section>
          <Section title={t('planForm.resources')}>
            <div className="grid gap-4 md:grid-cols-3">
              <TextField label={t('planForm.engineCpu')} type="number" step="0.25" min={0.25} {...text('engine_cpu')} />
              <TextField label={t('planForm.engineMemory')} type="number" min={128} {...text('engine_memory')} />
              <TextField label={t('planForm.sendingRate')} type="number" min={1} {...text('sending_rate')} />
              <TextField
                label={t('planForm.databaseCpu')}
                type="number"
                step="0.25"
                min={0.25}
                {...text('database_cpu')}
              />
              <TextField label={t('planForm.databaseMemory')} type="number" min={128} {...text('database_memory')} />
            </div>
          </Section>
          <ErrorAlert error={save.error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
            <Link to="/plans">
              <Button>{t('common.cancel')}</Button>
            </Link>
          </div>
        </form>
      </div>
    </>
  );
}
