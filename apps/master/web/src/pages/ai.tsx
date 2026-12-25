import { Alert, Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ActionWithReason, ErrorAlert, Section } from '../components.tsx';

type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'openai_compatible';

interface AiSettings {
  enabled: boolean;
  providers: { id: ProviderId; enabled: boolean; suggested_model: string | null }[];
}

interface TenantAi {
  blocked: boolean;
  platform_enabled: boolean;
  usage: { date: string; assistant_requests: number; mcp_tool_calls: number }[];
  totals: { assistant_requests: number; mcp_tool_calls: number };
}

/** Chave geral da IA e catálogo do assistente (provedores e modelo sugerido). */
export function AiSettingsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['ai-settings'],
    queryFn: () => api.request<AiSettings>('GET', '/api/settings/ai'),
  });
  const [form, setForm] = useState<AiSettings | null>(null);
  useEffect(() => {
    if (query.data) setForm(query.data);
  }, [query.data]);
  const save = useMutation({
    mutationFn: (value: AiSettings) => api.request<AiSettings>('PUT', '/api/settings/ai', value),
    onSuccess: (data) => {
      queryClient.setQueryData(['ai-settings'], data);
    },
  });
  if (!form) return <ErrorAlert error={query.error} />;
  const setProvider = (id: ProviderId, patch: Partial<AiSettings['providers'][number]>) => {
    setForm({ ...form, providers: form.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  };
  return (
    <Section title={t('ai.title')}>
      <form
        className="flex flex-col gap-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(form);
        }}
      >
        <p className="text-slate-600">{t('ai.intro')}</p>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(event) => {
              setForm({ ...form, enabled: event.target.checked });
            }}
          />
          {t('ai.enabled')}
        </label>
        {!form.enabled && <Alert tone="warning">{t('ai.killSwitchOn')}</Alert>}
        <table>
          <thead>
            <tr className="text-left text-xs text-slate-500">
              <th className="pb-1">{t('ai.provider')}</th>
              <th className="pb-1">{t('ai.providerEnabled')}</th>
              <th className="pb-1">{t('ai.suggestedModel')}</th>
            </tr>
          </thead>
          <tbody>
            {form.providers.map((provider) => (
              <tr key={provider.id}>
                <td className="pr-3">{t(`ai.providers.${provider.id}`)}</td>
                <td className="pr-3">
                  <input
                    type="checkbox"
                    aria-label={`${t(`ai.providers.${provider.id}`)} — ${t('ai.providerEnabled')}`}
                    checked={provider.enabled}
                    onChange={(event) => {
                      setProvider(provider.id, { enabled: event.target.checked });
                    }}
                  />
                </td>
                <td>
                  <TextField
                    label={t('ai.suggestedModel')}
                    className="[&>label]:sr-only"
                    value={provider.suggested_model ?? ''}
                    placeholder={t('ai.noSuggestion')}
                    onChange={(event) => {
                      setProvider(provider.id, { suggested_model: event.target.value.trim() || null });
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-xs text-slate-500">{t('ai.hint')}</p>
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

/** IA de um cliente: uso dos últimos 30 dias e bloqueio pela plataforma. */
export function TenantAiSection({ tenantId }: { tenantId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = ['tenant-ai', tenantId];
  const query = useQuery({ queryKey: key, queryFn: () => api.request<TenantAi>('GET', `/api/tenants/${tenantId}/ai`) });
  const change = useMutation({
    mutationFn: ({ blocked, reason }: { blocked: boolean; reason: string }) =>
      api.request<TenantAi>('PUT', `/api/tenants/${tenantId}/ai`, { blocked, reason }),
    onSuccess: async (data) => {
      queryClient.setQueryData(key, data);
      await queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });
    },
  });
  const data = query.data;
  const recent = data ? [...data.usage].reverse().slice(0, 7) : [];
  return (
    <Section title={t('ai.tenantTitle')}>
      <ErrorAlert error={query.error ?? change.error} />
      {data && (
        <div className="flex flex-col gap-3 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-slate-500">{t('ai.state')}</dt>
            <dd>
              {data.blocked ? (
                <Badge tone="error">{t('ai.blocked')}</Badge>
              ) : data.platform_enabled ? (
                <Badge tone="success">{t('ai.allowed')}</Badge>
              ) : (
                <Badge tone="warning">{t('ai.platformOff')}</Badge>
              )}
            </dd>
            <dt className="text-slate-500">{t('ai.last30')}</dt>
            <dd>
              {t('ai.totals', {
                assistant: data.totals.assistant_requests,
                mcp: data.totals.mcp_tool_calls,
              })}
            </dd>
          </dl>
          {recent.length > 0 && (
            <table className="text-xs">
              <thead>
                <tr className="text-left text-slate-500">
                  <th>{t('ai.date')}</th>
                  <th>{t('ai.assistant')}</th>
                  <th>{t('ai.mcp')}</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((row) => (
                  <tr key={row.date}>
                    <td>{row.date}</td>
                    <td>{row.assistant_requests}</td>
                    <td>{row.mcp_tool_calls}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ActionWithReason
            label={data.blocked ? t('ai.unblock') : t('ai.block')}
            variant={data.blocked ? 'secondary' : 'danger'}
            busy={change.isPending}
            onConfirm={(reason) => {
              change.mutate({ blocked: !data.blocked, reason });
            }}
          />
        </div>
      )}
    </Section>
  );
}
