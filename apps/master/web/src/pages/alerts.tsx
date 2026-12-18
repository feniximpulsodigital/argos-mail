import { Badge, Button } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Alert } from '../api.ts';
import { ErrorAlert, PageHeader } from '../components.tsx';
import { formatDateTime } from '../format.ts';

const TONES = { info: 'info', warning: 'warning', critical: 'error' } as const;

export function AlertsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'open' | 'all'>('open');
  const query = useQuery({
    queryKey: ['alerts', status],
    queryFn: () => api.request<{ data: Alert[] }>('GET', `/api/alerts?status=${status}`),
    refetchInterval: 30_000,
  });
  const resolve = useMutation({
    mutationFn: (id: string) => api.request('POST', `/api/alerts/${id}/resolution`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['alerts'] }),
  });

  return (
    <>
      <PageHeader
        title={t('alerts.title')}
        actions={(['open', 'all'] as const).map((value) => (
          <Button
            key={value}
            variant={status === value ? 'primary' : 'secondary'}
            onClick={() => {
              setStatus(value);
            }}
          >
            {t(`alerts.${value}`)}
          </Button>
        ))}
      />
      <ErrorAlert error={query.error ?? resolve.error} />
      {query.data?.data.length === 0 && <p className="text-slate-500">{t('alerts.empty')}</p>}
      <ul className="flex flex-col gap-3">
        {query.data?.data.map((alert) => (
          <li
            key={alert.id}
            className="flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-white p-4"
          >
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Badge tone={TONES[alert.severity]}>{t(`alerts.severity.${alert.severity}`)}</Badge>
                <span className="text-xs text-slate-500">{alert.kind}</span>
              </div>
              <p>{alert.message}</p>
              <p className="text-xs text-slate-500">
                {alert.resolved_at
                  ? t('alerts.resolved', { date: formatDateTime(alert.resolved_at) })
                  : t('alerts.since', { date: formatDateTime(alert.opened_at) })}
                {alert.tenant_id && (
                  <>
                    {' · '}
                    <Link to="/tenants/$tenantId" params={{ tenantId: alert.tenant_id }} className="underline">
                      {t('nav.tenants')}
                    </Link>
                  </>
                )}
              </p>
            </div>
            {!alert.resolved_at && (
              <Button
                variant="secondary"
                disabled={resolve.isPending}
                onClick={() => {
                  resolve.mutate(alert.id);
                }}
              >
                {t('alerts.resolve')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
