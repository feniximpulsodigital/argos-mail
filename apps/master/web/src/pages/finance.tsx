import { Alert, Button, Card } from '@argos/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api, type FinanceSummary, type Margins } from '../api.ts';
import { ErrorAlert, PageHeader, Section } from '../components.tsx';
import { formatBRL } from '../format.ts';

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <Card>
      <p className="text-sm text-slate-500">{label}</p>
      <p className="text-2xl font-semibold">{value}</p>
      {detail && <p className="text-xs text-slate-500">{detail}</p>}
    </Card>
  );
}

const pct = (bp: number) => `${(bp / 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;

export function FinancePage() {
  const { t } = useTranslation();
  const summary = useQuery({
    queryKey: ['finance', 'summary'],
    queryFn: () => api.request<FinanceSummary>('GET', '/api/finance/summary'),
  });
  const margins = useQuery({
    queryKey: ['finance', 'margins'],
    queryFn: () => api.request<Margins>('GET', '/api/finance/margins'),
  });
  const reconcile = useMutation({
    mutationFn: () => api.request<{ checked: number; synthesized: number }>('POST', '/api/finance/reconciliations'),
  });

  return (
    <>
      <PageHeader
        title={t('finance.title')}
        actions={
          <Button
            variant="secondary"
            disabled={reconcile.isPending}
            onClick={() => {
              reconcile.mutate();
            }}
          >
            {t('finance.reconcile')}
          </Button>
        }
      />
      <ErrorAlert error={summary.error ?? margins.error ?? reconcile.error} />
      {reconcile.data && <Alert tone="success">{t('finance.reconciled', reconcile.data)}</Alert>}
      {summary.data && (
        <div className="mb-6 grid gap-4 md:grid-cols-3">
          <Stat
            label={t('finance.mrr')}
            value={formatBRL(summary.data.mrr_cents)}
            detail={`${t('finance.arr', { value: formatBRL(summary.data.arr_cents) })} · ${t('finance.paying', { count: summary.data.paying_tenants })}`}
          />
          <Stat
            label={t('finance.forecast')}
            value={formatBRL(summary.data.forecast_30d_cents)}
            detail={t('finance.forecastCount', { count: summary.data.forecast_30d_payments })}
          />
          <Stat label={t('finance.received')} value={formatBRL(summary.data.received_30d_cents)} />
          <Stat
            label={t('finance.overdue')}
            value={formatBRL(summary.data.overdue_cents)}
            detail={t('finance.overdueCount', {
              payments: summary.data.overdue_payments,
              tenants: summary.data.overdue_tenants,
            })}
          />
          <Stat
            label={t('finance.churn')}
            value={String(summary.data.churn_30d.canceled)}
            detail={t('finance.churnRate', { rate: pct(summary.data.churn_30d.rate_bp) })}
          />
          <Stat label={t('finance.courtesy')} value={String(summary.data.courtesy_tenants)} />
        </div>
      )}
      {margins.data && (
        <div className="flex flex-col gap-4">
          <Section title={t('finance.marginsByPlan')}>
            <table className="w-full text-sm">
              <thead className="text-left text-slate-500">
                <tr>
                  <th>{t('finance.columns.plan')}</th>
                  <th>{t('finance.columns.tenants')}</th>
                  <th>{t('finance.columns.revenue')}</th>
                  <th>{t('finance.columns.margin')}</th>
                </tr>
              </thead>
              <tbody>
                {margins.data.plans.map((row) => (
                  <tr key={row.plan_id} className="border-t border-slate-100">
                    <td className="py-1">{row.plan_name}</td>
                    <td>{row.tenants}</td>
                    <td>{formatBRL(row.revenue_cents)}</td>
                    <td className={row.margin_cents < 0 ? 'text-red-700' : ''}>{formatBRL(row.margin_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          <Section title={t('finance.margins')}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-slate-500">
                  <tr>
                    <th>{t('finance.columns.tenant')}</th>
                    <th>{t('finance.columns.plan')}</th>
                    <th>{t('finance.columns.revenue')}</th>
                    <th>{t('finance.columns.emails')}</th>
                    <th>{t('finance.columns.send')}</th>
                    <th>{t('finance.columns.infra')}</th>
                    <th>{t('finance.columns.fees')}</th>
                    <th>{t('finance.columns.tax')}</th>
                    <th>{t('finance.columns.margin')}</th>
                  </tr>
                </thead>
                <tbody>
                  {margins.data.tenants.map((row) => (
                    <tr key={row.tenant_id} className="border-t border-slate-100">
                      <td className="py-1">
                        <Link
                          to="/tenants/$tenantId"
                          params={{ tenantId: row.tenant_id }}
                          className="text-brand-700 underline"
                        >
                          {row.display_name}
                        </Link>
                      </td>
                      <td>
                        {row.plan_name}
                        {row.billing_mode !== 'standard' && (
                          <span className="text-xs text-slate-500"> · {t(`billingMode.${row.billing_mode}`)}</span>
                        )}
                      </td>
                      <td>{formatBRL(row.revenue_cents)}</td>
                      <td>{row.emails_30d.toLocaleString('pt-BR')}</td>
                      <td>{formatBRL(row.send_cost_cents)}</td>
                      <td>{formatBRL(row.infra_cost_cents)}</td>
                      <td>{formatBRL(row.payment_fee_cents)}</td>
                      <td>{formatBRL(row.tax_cents)}</td>
                      <td className={row.margin_cents < 0 ? 'font-semibold text-red-700' : 'font-semibold'}>
                        {formatBRL(row.margin_cents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        </div>
      )}
    </>
  );
}
