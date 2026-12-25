import { Alert, Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type PlatformSettings } from '../api.ts';
import { centsToInput, ErrorAlert, PageHeader, parseReais, Section } from '../components.tsx';
import { AiSettingsSection } from './ai.tsx';

const settingsQuery = { queryKey: ['settings'], queryFn: () => api.request<PlatformSettings>('GET', '/api/settings') };

/** Pontos-base ↔ texto em %, com duas casas: 200 ↔ "2". */
const bpToInput = (bp: number) => (bp / 100).toString().replace('.', ',');
const inputToBp = (value: string) => Math.round(Number.parseFloat(value.replace(',', '.') || '0') * 100);

function AsaasSection({ settings }: { settings: PlatformSettings }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [environment, setEnvironment] = useState(settings.asaas.environment);
  const [apiKey, setApiKey] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['settings'] });
  const save = useMutation({
    mutationFn: () =>
      api.request('PUT', '/api/settings/asaas', { environment, ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}) }),
    onSuccess: async () => {
      setApiKey('');
      await refresh();
    },
  });
  const connect = useMutation({
    mutationFn: () => api.request('POST', '/api/settings/asaas/webhook'),
    onSuccess: refresh,
  });
  const reactivate = useMutation({ mutationFn: () => api.request('POST', '/api/settings/asaas/webhook/reactivation') });

  function submit(event: SyntheticEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <Section title={t('settings.asaas')}>
      <form className="grid gap-3 md:grid-cols-2" onSubmit={submit}>
        <SelectField
          label={t('settings.environment')}
          value={environment}
          hint={settings.asaas.production_allowed ? undefined : t('settings.productionBlocked')}
          onChange={(event) => {
            setEnvironment(event.target.value as 'sandbox' | 'production');
          }}
        >
          <option value="sandbox">{t('settings.sandbox')}</option>
          <option value="production" disabled={!settings.asaas.production_allowed}>
            {t('settings.production')}
          </option>
        </SelectField>
        <TextField
          label={t('settings.apiKey')}
          hint={t('settings.apiKeyHint')}
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={settings.asaas.has_api_key ? '••••••••' : '$aact_hmlg_…'}
          onChange={(event) => {
            setApiKey(event.target.value);
          }}
        />
        <div className="flex items-center gap-2 md:col-span-2">
          <Badge tone={settings.asaas.has_api_key ? 'success' : 'warning'}>
            {settings.asaas.has_api_key ? t('settings.apiKeySet') : t('settings.apiKeyMissing')}
          </Badge>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
      <div className="mt-4 flex flex-col gap-2 border-t border-slate-200 pt-4 text-sm">
        <p className="font-medium">{t('settings.webhook')}</p>
        <p className="text-slate-600">
          {t('settings.webhookUrl')}: <code>{settings.asaas.webhook_url}</code>
        </p>
        <p>
          {settings.asaas.webhook_id ? (
            <Badge tone="success">{t('settings.webhookConnected', { id: settings.asaas.webhook_id })}</Badge>
          ) : (
            <Badge tone="warning">{t('settings.webhookMissing')}</Badge>
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={!settings.asaas.has_api_key || connect.isPending}
            onClick={() => {
              connect.mutate();
            }}
          >
            {settings.asaas.webhook_id ? t('settings.reconnectWebhook') : t('settings.connectWebhook')}
          </Button>
          {settings.asaas.webhook_id && (
            <Button
              variant="secondary"
              disabled={reactivate.isPending}
              onClick={() => {
                reactivate.mutate();
              }}
            >
              {t('settings.reactivateWebhook')}
            </Button>
          )}
        </div>
        {reactivate.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
      </div>
      <ErrorAlert error={save.error ?? connect.error ?? reactivate.error} />
    </Section>
  );
}

function FiscalSection({ settings }: { settings: PlatformSettings }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const current = settings.fiscal;
  const [form, setForm] = useState({
    municipal_service_id: current?.municipal_service_id ?? '',
    municipal_service_code: current?.municipal_service_code ?? '',
    municipal_service_name: current?.municipal_service_name ?? '',
    service_description: current?.service_description ?? 'Licença de uso do software Argos Mail (SaaS)',
    observations: current?.observations ?? '',
    iss: bpToInput(current?.iss_bp ?? 0),
    retain_iss: current?.retain_iss ?? false,
    pis: bpToInput(current?.pis_bp ?? 0),
    cofins: bpToInput(current?.cofins_bp ?? 0),
    csll: bpToInput(current?.csll_bp ?? 0),
    inss: bpToInput(current?.inss_bp ?? 0),
    ir: bpToInput(current?.ir_bp ?? 0),
  });
  const [search, setSearch] = useState('');
  const services = useQuery({
    queryKey: ['municipal-services', search],
    queryFn: () =>
      api.request<{ data: { id: string; description: string; issTax?: number }[] }>(
        'GET',
        `/api/settings/municipal-services?q=${encodeURIComponent(search)}`,
      ),
    enabled: search.trim().length >= 2 && settings.asaas.has_api_key,
  });
  const save = useMutation({
    mutationFn: () =>
      api.request('PUT', '/api/settings/fiscal', {
        municipal_service_id: form.municipal_service_id.trim() || null,
        municipal_service_code: form.municipal_service_code.trim() || null,
        municipal_service_name: form.municipal_service_name,
        service_description: form.service_description,
        observations: form.observations,
        iss_bp: inputToBp(form.iss),
        retain_iss: form.retain_iss,
        pis_bp: inputToBp(form.pis),
        cofins_bp: inputToBp(form.cofins),
        csll_bp: inputToBp(form.csll),
        inss_bp: inputToBp(form.inss),
        ir_bp: inputToBp(form.ir),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }),
  });
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [key]: event.target.value }));
  };

  return (
    <Section title={t('settings.fiscal')}>
      {!current && <Alert tone="warning">{t('settings.fiscalHint')}</Alert>}
      <form
        className="mt-3 grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <TextField
          className="md:col-span-2"
          label={t('settings.searchService')}
          hint={t('settings.searchServiceHint')}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
          }}
        />
        {services.data && services.data.data.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm md:col-span-2">
            {services.data.data.map((service) => (
              <li key={service.id}>
                <button
                  type="button"
                  className="text-left text-brand-700 underline"
                  onClick={() => {
                    setForm((f) => ({
                      ...f,
                      municipal_service_id: service.id,
                      municipal_service_name: service.description,
                      iss: service.issTax !== undefined ? service.issTax.toString().replace('.', ',') : f.iss,
                    }));
                  }}
                >
                  {service.description}
                </button>
              </li>
            ))}
          </ul>
        )}
        <TextField
          label={t('settings.serviceId')}
          value={form.municipal_service_id}
          onChange={set('municipal_service_id')}
        />
        <TextField
          label={t('settings.serviceCode')}
          value={form.municipal_service_code}
          onChange={set('municipal_service_code')}
        />
        <TextField
          className="md:col-span-2"
          label={t('settings.serviceName')}
          required
          value={form.municipal_service_name}
          onChange={set('municipal_service_name')}
        />
        <TextField
          className="md:col-span-2"
          label={t('settings.serviceDescription')}
          required
          value={form.service_description}
          onChange={set('service_description')}
        />
        <TextField
          className="md:col-span-2"
          label={t('settings.observations')}
          value={form.observations}
          onChange={set('observations')}
        />
        <TextField label={t('settings.iss')} inputMode="decimal" value={form.iss} onChange={set('iss')} />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.retain_iss}
            onChange={(event) => {
              setForm((f) => ({ ...f, retain_iss: event.target.checked }));
            }}
          />
          {t('settings.retainIss')}
        </label>
        {(['pis', 'cofins', 'csll', 'inss', 'ir'] as const).map((key) => (
          <TextField key={key} label={t(`settings.${key}`)} inputMode="decimal" value={form[key]} onChange={set(key)} />
        ))}
        <div className="md:col-span-2">
          <ErrorAlert error={save.error} />
          {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
        </div>
        <div>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function RulesSection({ settings }: { settings: PlatformSettings }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    stop_engine_after_days: String(settings.billing.stop_engine_after_days),
    min_charge: centsToInput(settings.billing.min_charge_cents),
    upgrade_due_days: String(settings.billing.upgrade_due_days),
    manual_first_due_days: String(settings.billing.manual_first_due_days),
    courtesy_default_end_action: settings.billing.courtesy_default_end_action,
  });
  const save = useMutation({
    mutationFn: () =>
      api.request('PUT', '/api/settings/billing', {
        stop_engine_after_days: Number.parseInt(form.stop_engine_after_days, 10),
        min_charge_cents: parseReais(form.min_charge),
        upgrade_due_days: Number.parseInt(form.upgrade_due_days, 10),
        manual_first_due_days: Number.parseInt(form.manual_first_due_days, 10),
        courtesy_default_end_action: form.courtesy_default_end_action,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }),
  });
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [key]: event.target.value }));
  };
  return (
    <Section title={t('settings.rules')}>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <TextField
          label={t('settings.stopEngineAfter')}
          type="number"
          min={0}
          value={form.stop_engine_after_days}
          onChange={set('stop_engine_after_days')}
        />
        <TextField
          label={t('settings.minCharge')}
          inputMode="decimal"
          value={form.min_charge}
          onChange={set('min_charge')}
        />
        <TextField
          label={t('settings.upgradeDueDays')}
          type="number"
          min={1}
          value={form.upgrade_due_days}
          onChange={set('upgrade_due_days')}
        />
        <TextField
          label={t('settings.manualFirstDueDays')}
          type="number"
          min={0}
          value={form.manual_first_due_days}
          onChange={set('manual_first_due_days')}
        />
        <SelectField
          label={t('settings.courtesyDefault')}
          value={form.courtesy_default_end_action}
          onChange={(event) => {
            setForm((f) => ({ ...f, courtesy_default_end_action: event.target.value as 'convert' | 'suspend' }));
          }}
        >
          <option value="suspend">{t('tenantForm.endSuspend')}</option>
          <option value="convert">{t('tenantForm.endConvert')}</option>
        </SelectField>
        <ErrorAlert error={save.error} />
        {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
        <div>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function CostsSection({ settings }: { settings: PlatformSettings }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const c = settings.costs;
  const [form, setForm] = useState({
    send_cost: (c.send_cost_usd_micros_per_thousand / 1_000_000).toString().replace('.', ','),
    usd_brl: centsToInput(c.usd_brl_cents),
    infra: centsToInput(c.infra_cost_cents_per_silo),
    fee: bpToInput(c.payment_fee_bp),
    fee_fixed: centsToInput(c.payment_fee_fixed_cents),
    tax: bpToInput(c.tax_bp),
  });
  const save = useMutation({
    mutationFn: () =>
      api.request('PUT', '/api/settings/costs', {
        send_cost_usd_micros_per_thousand: Math.round(
          Number.parseFloat(form.send_cost.replace(',', '.') || '0') * 1_000_000,
        ),
        usd_brl_cents: parseReais(form.usd_brl),
        infra_cost_cents_per_silo: parseReais(form.infra),
        payment_fee_bp: inputToBp(form.fee),
        payment_fee_fixed_cents: parseReais(form.fee_fixed),
        tax_bp: inputToBp(form.tax),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }),
  });
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [key]: event.target.value }));
  };
  return (
    <Section title={t('settings.costs')}>
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <TextField
          label={t('settings.sendCost')}
          inputMode="decimal"
          value={form.send_cost}
          onChange={set('send_cost')}
        />
        <TextField label={t('settings.usdBrl')} inputMode="decimal" value={form.usd_brl} onChange={set('usd_brl')} />
        <TextField label={t('settings.infraCost')} inputMode="decimal" value={form.infra} onChange={set('infra')} />
        <TextField label={t('settings.paymentFee')} inputMode="decimal" value={form.fee} onChange={set('fee')} />
        <TextField
          label={t('settings.paymentFeeFixed')}
          inputMode="decimal"
          value={form.fee_fixed}
          onChange={set('fee_fixed')}
        />
        <TextField label={t('settings.tax')} inputMode="decimal" value={form.tax} onChange={set('tax')} />
        <div className="md:col-span-2">
          <ErrorAlert error={save.error} />
          {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
        </div>
        <div>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

export function SettingsPage() {
  const { t } = useTranslation();
  const query = useQuery(settingsQuery);
  return (
    <>
      <PageHeader title={t('settings.title')} />
      <ErrorAlert error={query.error} />
      {query.data && (
        <div className="grid gap-4 lg:grid-cols-2">
          <AsaasSection settings={query.data} />
          <RulesSection settings={query.data} />
          <FiscalSection settings={query.data} />
          <CostsSection settings={query.data} />
          <AiSettingsSection />
        </div>
      )}
    </>
  );
}
