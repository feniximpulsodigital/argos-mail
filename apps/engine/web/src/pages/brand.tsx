import { Alert, Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ConfirmButton, ErrorAlert, PageHeader, Section } from '../components.tsx';
import type { BrandSettings, ConsoleDomain } from '../ecosystem-api.ts';
import { formatDateTime } from '../format.ts';

interface BrandDraft {
  name: string;
  logo_url: string;
  primary_color: string;
  accent_color: string;
}

const DOMAIN_TONE = { pending: 'warning', active: 'success', failed: 'error' } as const;

function BrandSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['brand-settings'],
    queryFn: () => api.request<BrandSettings>('GET', '/console-api/brand-settings'),
  });
  const [draft, setDraft] = useState<BrandDraft | null>(null);
  useEffect(() => {
    const data = settings.data;
    if (!data) return;
    setDraft({
      name: data.saved?.name ?? '',
      logo_url: data.saved?.logo_url ?? '',
      primary_color: data.saved?.primary_color ?? data.effective.primary_color,
      accent_color: data.saved?.accent_color ?? data.effective.accent_color,
    });
  }, [settings.data]);
  const save = useMutation({
    mutationFn: (value: BrandDraft) =>
      api.request<BrandSettings>('PUT', '/console-api/brand-settings', {
        name: value.name.trim() || null,
        logo_url: value.logo_url.trim() || null,
        primary_color: value.primary_color,
        accent_color: value.accent_color,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(['brand-settings'], data);
    },
  });
  const data = settings.data;
  return (
    <Section title={t('brand.brandTitle')}>
      <ErrorAlert error={settings.error} />
      {data && !data.available && <Alert tone="info">{t('brand.unavailable')}</Alert>}
      {data?.available && draft && (
        <form
          className="flex max-w-xl flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(draft);
          }}
        >
          <TextField
            label={t('brand.name')}
            maxLength={80}
            value={draft.name}
            onChange={(event) => {
              setDraft({ ...draft, name: event.target.value });
            }}
          />
          <TextField
            label={t('brand.logo')}
            hint={t('brand.logoHint')}
            type="url"
            value={draft.logo_url}
            onChange={(event) => {
              setDraft({ ...draft, logo_url: event.target.value });
            }}
          />
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="color"
                value={draft.primary_color}
                onChange={(event) => {
                  setDraft({ ...draft, primary_color: event.target.value });
                }}
              />
              {t('brand.primary')}
            </label>
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="color"
                value={draft.accent_color}
                onChange={(event) => {
                  setDraft({ ...draft, accent_color: event.target.value });
                }}
              />
              {t('brand.accent')}
            </label>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium">{t('brand.preview')}</p>
            <div className="flex items-center gap-3 rounded border border-slate-200 p-3">
              {draft.logo_url.startsWith('https://') && <img src={draft.logo_url} alt="" className="h-8 w-auto" />}
              <span className="font-semibold" style={{ color: draft.primary_color }}>
                {draft.name || data.effective.name}
              </span>
              <span className="rounded px-3 py-1 text-sm text-white" style={{ backgroundColor: draft.primary_color }}>
                {t('common.save')}
              </span>
              <span className="h-4 w-4 rounded-full" style={{ backgroundColor: draft.accent_color }} />
            </div>
          </div>
          <ErrorAlert error={save.error} />
          {save.isSuccess && <Alert tone="success">{t('brand.reloadHint')}</Alert>}
          <div>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      )}
    </Section>
  );
}

function DomainSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const domain = useQuery({
    queryKey: ['console-domain'],
    queryFn: () => api.request<ConsoleDomain>('GET', '/console-api/console-domain'),
  });
  const [value, setValue] = useState('');
  const onData = (data: ConsoleDomain) => {
    queryClient.setQueryData(['console-domain'], data);
  };
  const save = useMutation({
    mutationFn: () => api.request<ConsoleDomain>('PUT', '/console-api/console-domain', { domain: value.trim() }),
    onSuccess: onData,
  });
  const check = useMutation({
    mutationFn: () => api.request<ConsoleDomain>('POST', '/console-api/console-domain/checks'),
    onSuccess: onData,
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', '/console-api/console-domain'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['console-domain'] }),
  });
  const data = domain.data;
  return (
    <Section title={t('brand.domainTitle')}>
      <ErrorAlert error={domain.error} />
      {data && !data.available && !data.domain && <Alert tone="info">{t('brand.domainUnavailable')}</Alert>}
      {data?.domain && (
        <div className="mb-4 flex flex-col gap-2 text-sm">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{data.domain}</span>
            {data.status && <Badge tone={DOMAIN_TONE[data.status]}>{t(`brand.domainStatus.${data.status}`)}</Badge>}
          </p>
          {data.error && <Alert tone="warning">{data.error}</Alert>}
          {data.status !== 'active' && (
            <div>
              <p>{t('brand.cnameStep')}</p>
              <code className="mt-1 block rounded bg-slate-100 p-2">
                {data.domain} CNAME {data.cname_target}
              </code>
            </div>
          )}
          {data.checked_at && <p className="text-xs text-slate-500">{formatDateTime(data.checked_at)}</p>}
          <div className="flex flex-wrap gap-2">
            {data.status !== 'active' && (
              <Button
                variant="secondary"
                disabled={check.isPending}
                onClick={() => {
                  check.mutate();
                }}
              >
                {t('brand.check')}
              </Button>
            )}
            <ConfirmButton
              label={t('brand.removeDomain')}
              busy={remove.isPending}
              onConfirm={() => {
                remove.mutate();
              }}
            />
          </div>
        </div>
      )}
      {data?.available && (
        <form
          className="flex max-w-xl flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <TextField
            label={t('brand.domain')}
            hint={t('brand.domainHint')}
            required
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
            }}
          />
          <Button type="submit" disabled={save.isPending}>
            {t('brand.domainSave')}
          </Button>
        </form>
      )}
      <ErrorAlert error={save.error ?? check.error ?? remove.error} />
    </Section>
  );
}

export function BrandPage() {
  const { t } = useTranslation();
  return (
    <>
      <PageHeader title={t('brand.title')} intro={t('brand.intro')} />
      <div className="flex flex-col gap-4">
        <BrandSection />
        <DomainSection />
      </div>
    </>
  );
}
