import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, createRoute, createRouter, Outlet, redirect } from '@tanstack/react-router';
import { sessionQuery } from './api.ts';
import { Layout } from './layout.tsx';
import { AnnouncementsPage } from './pages/announcements.tsx';
import { AlertsPage } from './pages/alerts.tsx';
import { DashboardPage } from './pages/dashboard.tsx';
import { FinancePage } from './pages/finance.tsx';
import { LoginPage } from './pages/login.tsx';
import { PlanFormPage, PlansPage } from './pages/plans.tsx';
import { ProvisioningRunPage } from './pages/provisioning-run.tsx';
import { ServersPage } from './pages/servers.tsx';
import { EngineVersionsPage } from './pages/engine-versions.tsx';
import { SettingsPage } from './pages/settings.tsx';
import { TenantDetailPage } from './pages/tenant-detail.tsx';
import { NewTenantPage, TenantsPage } from './pages/tenants.tsx';
import { UsersPage } from './pages/users.tsx';

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: Outlet });

const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: LoginPage });

/** Área autenticada: só com sessão completa (senha + 2FA); qualquer outra coisa volta ao login. */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  component: Layout,
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.query({ ...sessionQuery, staleTime: 'static' }).catch(() => null);
    if (session?.stage !== 'active') {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- o TanStack Router redireciona lançando o objeto de redirect
      throw redirect({ to: '/login' });
    }
  },
});

const indexRoute = createRoute({ getParentRoute: () => appRoute, path: '/', component: DashboardPage });
const tenantsRoute = createRoute({ getParentRoute: () => appRoute, path: '/tenants', component: TenantsPage });
const newTenantRoute = createRoute({ getParentRoute: () => appRoute, path: '/tenants/new', component: NewTenantPage });
const tenantRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/tenants/$tenantId',
  component: TenantDetailPage,
});
const runRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/provisioning-runs/$runId',
  component: ProvisioningRunPage,
});
const plansRoute = createRoute({ getParentRoute: () => appRoute, path: '/plans', component: PlansPage });
const newPlanRoute = createRoute({ getParentRoute: () => appRoute, path: '/plans/new', component: PlanFormPage });
const planRoute = createRoute({ getParentRoute: () => appRoute, path: '/plans/$planId', component: PlanFormPage });
const serversRoute = createRoute({ getParentRoute: () => appRoute, path: '/servers', component: ServersPage });
const engineVersionsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/engine-versions',
  component: EngineVersionsPage,
});
const alertsRoute = createRoute({ getParentRoute: () => appRoute, path: '/alerts', component: AlertsPage });
const usersRoute = createRoute({ getParentRoute: () => appRoute, path: '/users', component: UsersPage });
const financeRoute = createRoute({ getParentRoute: () => appRoute, path: '/finance', component: FinancePage });
const settingsRoute = createRoute({ getParentRoute: () => appRoute, path: '/settings', component: SettingsPage });
const announcementsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/announcements',
  component: AnnouncementsPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  appRoute.addChildren([
    indexRoute,
    tenantsRoute,
    newTenantRoute,
    tenantRoute,
    runRoute,
    plansRoute,
    newPlanRoute,
    planRoute,
    serversRoute,
    engineVersionsRoute,
    alertsRoute,
    usersRoute,
    financeRoute,
    settingsRoute,
    announcementsRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({ routeTree, context: { queryClient }, defaultPreload: false });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
