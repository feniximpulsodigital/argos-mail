import { Card } from '@argos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api, type TenantStatus } from '../api.ts';
import { ErrorAlert, PageHeader, TenantStatusBadge } from '../components.tsx';

interface Dashboard {
  tenants_by_status: Partial<Record<TenantStatus, number>>;
  open_alerts: number;
  open_critical_alerts: number;
}

const ORDER: TenantStatus[] = ['active', 'provisioning', 'pending_payment', 'suspended', 'canceled', 'deleted'];

export function DashboardPage() {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api.request<Dashboard>('GET', '/api/dashboard'),
    refetchInterval: 30_000,
  });
  return (
    <>
      <PageHeader title={t('dashboard.title')} />
      <ErrorAlert error={query.error} />
      {query.data && (
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <h2 className="mb-3 font-semibold">{t('dashboard.tenantsByStatus')}</h2>
            <ul className="flex flex-col gap-2">
              {ORDER.map((status) => (
                <li key={status} className="flex items-center justify-between">
                  <TenantStatusBadge status={status} />
                  <span className="text-lg font-semibold">{query.data.tenants_by_status[status] ?? 0}</span>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <h2 className="mb-3 font-semibold">{t('dashboard.openAlerts')}</h2>
            <p className="text-4xl font-semibold">{query.data.open_alerts}</p>
            <p className="text-sm text-red-700">
              {query.data.open_critical_alerts} {t('dashboard.criticalAlerts')}
            </p>
            <Link to="/alerts" className="mt-3 inline-block text-sm text-brand-700 underline">
              {t('dashboard.seeAlerts')}
            </Link>
          </Card>
        </div>
      )}
    </>
  );
}
