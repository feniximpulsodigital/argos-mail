import { Alert, Badge } from '@argos/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { Cell, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import type { HealthLevel, SendingHealth } from '../sending-api.ts';

const TONES: Record<HealthLevel, 'success' | 'warning' | 'error'> = {
  green: 'success',
  yellow: 'warning',
  red: 'error',
};

const percent = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 2 }).format(value);

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white p-3">
      <div className="text-xs uppercase text-slate-500">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export function SendingHealthPage() {
  const { t } = useTranslation();
  const key = useWorkspaceKey('sending-health');
  const health = useQuery({ queryKey: key, queryFn: () => api.request<SendingHealth>('GET', '/v1/sending-health') });
  const data = health.data;
  if (!data) return <ErrorAlert error={health.error} />;
  const number = (value: number) => value.toLocaleString('pt-BR');
  return (
    <>
      <PageHeader
        title={t('health.title')}
        intro={t('health.intro', { days: data.period_days })}
        actions={<Badge tone={TONES[data.level]}>{t(`health.level.${data.level}`)}</Badge>}
      />
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <Stat label={t('health.accepted')} value={number(data.totals.accepted)} />
          <Stat label={t('health.delivered')} value={number(data.totals.delivered)} />
          <Stat label={t('health.opened')} value={number(data.totals.opened)} />
          <Stat label={t('health.bounceRate')} value={percent(data.bounce_rate)} />
          <Stat label={t('health.complaintRate')} value={percent(data.complaint_rate)} />
        </div>
        <Section title={t('health.checks')}>
          <div className="flex flex-col gap-2">
            {data.checks.map((check) => (
              <Alert key={check.id} tone={TONES[check.level]}>
                {check.message}
              </Alert>
            ))}
          </div>
        </Section>
        <Section title={t('health.domains')}>
          <Table head={[t('health.domains'), t('health.status'), t('health.verifiedAt')]}>
            {data.domains.map((domain) => (
              <tr key={domain.id} className="border-b border-slate-100">
                <Cell>{domain.domain}</Cell>
                <Cell>
                  <Badge
                    tone={domain.status === 'verified' ? 'success' : domain.status === 'failed' ? 'error' : 'warning'}
                  >
                    {t(`domains.status.${domain.status}`)}
                  </Badge>
                </Cell>
                <Cell>{formatDateTime(domain.verified_at)}</Cell>
              </tr>
            ))}
          </Table>
        </Section>
      </div>
    </>
  );
}
