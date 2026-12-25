import { Button } from '@argos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api, sessionQuery } from './api.ts';

const NAV = [
  { to: '/', key: 'nav.dashboard' },
  { to: '/tenants', key: 'nav.tenants' },
  { to: '/plans', key: 'nav.plans' },
  { to: '/servers', key: 'nav.servers' },
  { to: '/engine-versions', key: 'nav.engineVersions' },
  { to: '/alerts', key: 'nav.alerts' },
  { to: '/announcements', key: 'nav.announcements' },
  { to: '/finance', key: 'nav.finance' },
  { to: '/settings', key: 'nav.settings' },
  { to: '/users', key: 'nav.users' },
] as const;

export function Layout() {
  const { t } = useTranslation();
  const session = useQuery(sessionQuery);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  async function logout() {
    await api.request('POST', '/api/auth/logout');
    api.setCsrfToken(null);
    queryClient.clear();
    await navigate({ to: '/login' });
  }

  return (
    <div className="flex min-h-screen">
      <aside className="flex w-56 shrink-0 flex-col border-r border-slate-200 bg-white p-4">
        <p className="mb-6 text-lg font-semibold text-brand-700">
          {t('app.name')} <span className="text-sm font-normal text-slate-500">{t('app.area')}</span>
        </p>
        <nav className="flex flex-col gap-1">
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: item.to === '/' }}
              className="rounded-md px-3 py-2 text-sm text-slate-700 hover:bg-slate-100"
              activeProps={{ className: 'bg-brand-50 font-medium text-brand-700' }}
            >
              {t(item.key)}
            </Link>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-2 border-t border-slate-200 pt-4 text-sm">
          {session.data && (
            <>
              <span className="font-medium">{session.data.user.name}</span>
              <span className="text-xs text-slate-500">
                {session.data.user.email} · {t(`roles.${session.data.user.role}`)}
              </span>
            </>
          )}
          <Button variant="secondary" onClick={() => void logout()}>
            {t('nav.logout')}
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-8">
        <Outlet />
      </main>
    </div>
  );
}
