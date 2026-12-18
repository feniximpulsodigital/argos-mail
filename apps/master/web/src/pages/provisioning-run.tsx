import { Button } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api, type RunDetail } from '../api.ts';
import { ErrorAlert, PageHeader, RunStatusBadge } from '../components.tsx';
import { formatDateTime } from '../format.ts';

const ICONS = { pending: '○', running: '◔', succeeded: '●', failed: '✕' } as const;
const COLORS = {
  pending: 'text-slate-400',
  running: 'text-sky-600',
  succeeded: 'text-green-600',
  failed: 'text-red-600',
} as const;

/** Progresso de uma execução de provisionamento, passo a passo, com reexecução. */
export function ProvisioningRunPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { runId = '' } = useParams({ strict: false });
  const run = useQuery({
    queryKey: ['run', runId],
    queryFn: () => api.request<RunDetail>('GET', `/api/provisioning-runs/${runId}`),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'pending' || status === 'running' ? 2000 : false;
    },
  });
  const retry = useMutation({
    mutationFn: () => api.request('POST', `/api/provisioning-runs/${runId}/retries`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['run', runId] }),
  });

  if (!run.data) return <ErrorAlert error={run.error} />;
  const data = run.data;
  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {t('run.title')} <RunStatusBadge status={data.status} />
          </span>
        }
        actions={
          <>
            {data.status === 'failed' && (
              <Button
                disabled={retry.isPending}
                onClick={() => {
                  retry.mutate();
                }}
              >
                {t('run.retry')}
              </Button>
            )}
            <Link to="/tenants/$tenantId" params={{ tenantId: data.tenant_id }}>
              <Button>{t('run.backToTenant')}</Button>
            </Link>
          </>
        }
      />
      <ErrorAlert error={retry.error} />
      <ol className="flex max-w-2xl flex-col gap-2">
        {data.steps.map((step) => (
          <li key={step.step} className="rounded-md border bg-white p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                <span className={`text-lg ${COLORS[step.status]}`} aria-hidden>
                  {ICONS[step.status]}
                </span>
                {t(`steps.${step.step}`, { defaultValue: step.step })}
              </span>
              <span className="text-xs text-slate-500">
                {step.attempts > 0 && t('run.attempts', { count: step.attempts })}
                {step.finished_at && ` · ${formatDateTime(step.finished_at)}`}
              </span>
            </div>
            {step.error && <p className="mt-2 font-mono text-xs break-all text-red-700">{step.error}</p>}
          </li>
        ))}
      </ol>
    </>
  );
}
