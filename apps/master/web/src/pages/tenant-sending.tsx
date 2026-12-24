import { Badge } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ActionWithReason, ErrorAlert, Section } from '../components.tsx';
import { formatDateTime } from '../format.ts';

interface SendingOverview {
  paused: boolean;
  pausedAt: string | null;
  pauseReason: string | null;
  sesTenantName: string | null;
  region: string | null;
  domains: { id: string; domain: string; dkimStatus: string; mailFromStatus: string; verifiedAt: string | null }[];
  last30Days: { emailsSent: number; bounces: number; complaints: number };
}

function rate(part: number, total: number): string {
  return total === 0 ? '—' : `${((part / total) * 100).toFixed(2)}%`;
}

/** Envio do cliente: domínios, volume e reputação dos últimos 30 dias, e pausa pela plataforma. */
export function TenantSending({ tenantId }: { tenantId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = ['tenant-sending', tenantId];
  const overview = useQuery({
    queryKey: key,
    queryFn: () => api.request<SendingOverview>('GET', `/api/tenants/${tenantId}/sending`),
  });
  const change = useMutation({
    mutationFn: ({ paused, reason }: { paused: boolean; reason: string }) =>
      api.request<SendingOverview>('POST', `/api/tenants/${tenantId}/${paused ? 'sending-pause' : 'sending-resume'}`, {
        reason,
      }),
    onSuccess: async (data) => {
      queryClient.setQueryData(key, data);
      await queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });
    },
  });
  const data = overview.data;
  return (
    <Section title={t('sending.title')}>
      <ErrorAlert error={overview.error ?? change.error} />
      {data && (
        <div className="flex flex-col gap-3 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-slate-500">{t('sending.state')}</dt>
            <dd>
              {data.paused ? (
                <Badge tone="error">{t('sending.paused')}</Badge>
              ) : (
                <Badge tone="success">{t('sending.active')}</Badge>
              )}
              {data.paused && data.pauseReason && (
                <span className="ml-2 text-xs text-slate-500">
                  {t('sending.pausedSince', { time: formatDateTime(data.pausedAt), reason: data.pauseReason })}
                </span>
              )}
            </dd>
            <dt className="text-slate-500">{t('sending.sesTenant')}</dt>
            <dd>{data.sesTenantName ? `${data.sesTenantName} (${data.region ?? ''})` : '—'}</dd>
            <dt className="text-slate-500">{t('sending.volume')}</dt>
            <dd>{t('sending.volumeValue', { count: data.last30Days.emailsSent })}</dd>
            <dt className="text-slate-500">{t('sending.reputation')}</dt>
            <dd>
              {t('sending.reputationValue', {
                bounces: rate(data.last30Days.bounces, data.last30Days.emailsSent),
                complaints: rate(data.last30Days.complaints, data.last30Days.emailsSent),
              })}
            </dd>
          </dl>
          <div>
            <h3 className="mb-1 text-xs font-semibold text-slate-500 uppercase">{t('sending.domains')}</h3>
            {data.domains.length === 0 ? (
              <p className="text-slate-500">{t('sending.noDomains')}</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {data.domains.map((domain) => (
                  <li key={domain.id} className="flex items-center gap-2">
                    <span className="font-mono">{domain.domain}</span>
                    <Badge tone={domain.verifiedAt ? 'success' : 'warning'}>
                      {domain.verifiedAt ? t('sending.verified') : t('sending.pending')}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <ActionWithReason
            label={data.paused ? t('sending.resume') : t('sending.pause')}
            variant={data.paused ? 'secondary' : 'danger'}
            busy={change.isPending}
            onConfirm={(reason) => {
              change.mutate({ paused: !data.paused, reason });
            }}
          />
        </div>
      )}
    </Section>
  );
}
