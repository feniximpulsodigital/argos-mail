import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, createRoute, createRouter, Outlet, redirect } from '@tanstack/react-router';
import { sessionQuery } from './api.ts';
import { Layout } from './layout.tsx';
import { AiPage, OAuthConsentPage } from './pages/ai.tsx';
import { ApiKeysPage } from './pages/api-keys.tsx';
import { AuditLogPage } from './pages/audit-log.tsx';
import { ActivatePage, LoginPage, SupportEntryPage } from './pages/auth.tsx';
import { ContactDetailPage, ContactsPage } from './pages/contacts.tsx';
import { FieldsPage } from './pages/fields.tsx';
import { HomePage, PlanPage } from './pages/home.tsx';
import { ImportsPage } from './pages/imports.tsx';
import { ListDetailPage, ListsPage } from './pages/lists.tsx';
import { MePage } from './pages/me.tsx';
import { MembersPage } from './pages/members.tsx';
import { AutomationPage, AutomationsPage } from './pages/automations.tsx';
import { BroadcastPage, BroadcastsPage } from './pages/broadcasts.tsx';
import { SegmentPage, SegmentsPage } from './pages/segments.tsx';
import { DomainsPage } from './pages/domains.tsx';
import { BrandPage } from './pages/brand.tsx';
import { FilesPage } from './pages/files.tsx';
import { RetentionPage } from './pages/retention.tsx';
import { WebhooksPage } from './pages/webhooks.tsx';
import { MessageDetailPage, MessagesPage } from './pages/messages.tsx';
import { SendersPage } from './pages/senders.tsx';
import { SendingHealthPage } from './pages/sending-health.tsx';
import { TemplateEditorPage, TemplatesPage } from './pages/templates.tsx';
import { TransactionalPage } from './pages/transactional.tsx';
import { WorkspacesPage } from './pages/workspaces.tsx';

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: Outlet });

const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: LoginPage });
const activateRoute = createRoute({ getParentRoute: () => rootRoute, path: '/activate', component: ActivatePage });
const supportRoute = createRoute({ getParentRoute: () => rootRoute, path: '/suporte', component: SupportEntryPage });
/** Consentimento OAuth das IAs (MCP): fora do layout; pede login e volta para cá. */
const consentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/oauth/consent',
  component: OAuthConsentPage,
});

/** Área autenticada: só com sessão completa (senha ou código + 2FA, quando ativo). */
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

const homeRoute = createRoute({ getParentRoute: () => appRoute, path: '/', component: HomePage });
const contactsRoute = createRoute({ getParentRoute: () => appRoute, path: '/contacts', component: ContactsPage });
const contactRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/contacts/$contactId',
  component: ContactDetailPage,
});
const listsRoute = createRoute({ getParentRoute: () => appRoute, path: '/lists', component: ListsPage });
const listRoute = createRoute({ getParentRoute: () => appRoute, path: '/lists/$listId', component: ListDetailPage });
const importsRoute = createRoute({ getParentRoute: () => appRoute, path: '/imports', component: ImportsPage });
const fieldsRoute = createRoute({ getParentRoute: () => appRoute, path: '/fields', component: FieldsPage });
const apiKeysRoute = createRoute({ getParentRoute: () => appRoute, path: '/api-keys', component: ApiKeysPage });
const auditLogRoute = createRoute({ getParentRoute: () => appRoute, path: '/audit-log', component: AuditLogPage });
const workspacesRoute = createRoute({ getParentRoute: () => appRoute, path: '/workspaces', component: WorkspacesPage });
const membersRoute = createRoute({ getParentRoute: () => appRoute, path: '/members', component: MembersPage });
const planRoute = createRoute({ getParentRoute: () => appRoute, path: '/plano', component: PlanPage });
const meRoute = createRoute({ getParentRoute: () => appRoute, path: '/me', component: MePage });
const broadcastsRoute = createRoute({ getParentRoute: () => appRoute, path: '/broadcasts', component: BroadcastsPage });
const broadcastRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/broadcasts/$broadcastId',
  component: BroadcastPage,
});
const segmentsRoute = createRoute({ getParentRoute: () => appRoute, path: '/segments', component: SegmentsPage });
const segmentRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/segments/$segmentId',
  component: SegmentPage,
});
const automationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/automations',
  component: AutomationsPage,
});
const automationRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/automations/$automationId',
  component: AutomationPage,
});
const domainsRoute = createRoute({ getParentRoute: () => appRoute, path: '/domains', component: DomainsPage });
const sendersRoute = createRoute({ getParentRoute: () => appRoute, path: '/senders', component: SendersPage });
const templatesRoute = createRoute({ getParentRoute: () => appRoute, path: '/templates', component: TemplatesPage });
const templateRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/templates/$templateId',
  component: TemplateEditorPage,
});
const transactionalRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/transactional',
  component: TransactionalPage,
});
const messagesRoute = createRoute({ getParentRoute: () => appRoute, path: '/messages', component: MessagesPage });
const messageRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/messages/$messageId',
  component: MessageDetailPage,
});
const webhooksRoute = createRoute({ getParentRoute: () => appRoute, path: '/webhooks', component: WebhooksPage });
const filesRoute = createRoute({ getParentRoute: () => appRoute, path: '/files', component: FilesPage });
const retentionRoute = createRoute({ getParentRoute: () => appRoute, path: '/retention', component: RetentionPage });
const brandRoute = createRoute({ getParentRoute: () => appRoute, path: '/brand', component: BrandPage });
const aiRoute = createRoute({ getParentRoute: () => appRoute, path: '/ai', component: AiPage });
const sendingHealthRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/sending-health',
  component: SendingHealthPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  activateRoute,
  supportRoute,
  consentRoute,
  appRoute.addChildren([
    homeRoute,
    contactsRoute,
    contactRoute,
    listsRoute,
    listRoute,
    importsRoute,
    fieldsRoute,
    apiKeysRoute,
    auditLogRoute,
    workspacesRoute,
    membersRoute,
    planRoute,
    meRoute,
    broadcastsRoute,
    broadcastRoute,
    segmentsRoute,
    segmentRoute,
    automationsRoute,
    automationRoute,
    domainsRoute,
    sendersRoute,
    templatesRoute,
    templateRoute,
    transactionalRoute,
    messagesRoute,
    messageRoute,
    sendingHealthRoute,
    aiRoute,
    webhooksRoute,
    filesRoute,
    retentionRoute,
    brandRoute,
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
