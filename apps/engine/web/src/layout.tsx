import { Alert, Button, Card } from '@argos/ui';
import { BrandLogo } from './brand.tsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  sessionQuery,
  WORKSPACE_HEADER,
  type AccountState,
  type Announcement,
  type Permission,
  type SessionInfo,
} from './api.ts';
import {
  ConsoleContext,
  hasPermission,
  storedWorkspace,
  storeWorkspace,
  type ConsoleContextValue,
} from './console-context.tsx';
import { AssistantLauncher } from './assistant.tsx';
import { formatBRL, formatDate } from './format.ts';
import { AuthShell, TotpSetup } from './pages/auth.tsx';

type NavPath =
  | '/'
  | '/contacts'
  | '/lists'
  | '/imports'
  | '/fields'
  | '/api-keys'
  | '/audit-log'
  | '/workspaces'
  | '/members'
  | '/plano'
  | '/me'
  | '/broadcasts'
  | '/domains'
  | '/senders'
  | '/templates'
  | '/transactional'
  | '/messages'
  | '/sending-health'
  | '/segments'
  | '/automations'
  | '/ai'
  | '/webhooks'
  | '/files'
  | '/retention'
  | '/brand';

interface NavItem {
  to: NavPath;
  key: string;
  permission?: Permission;
  ownerOnly?: boolean;
}

const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'nav.groupAudience',
    items: [
      { to: '/', key: 'nav.home' },
      { to: '/contacts', key: 'nav.contacts', permission: 'contacts.read' },
      { to: '/lists', key: 'nav.lists', permission: 'lists.read' },
      { to: '/imports', key: 'nav.imports', permission: 'contacts.write' },
      { to: '/fields', key: 'nav.fields', permission: 'contacts.read' },
      { to: '/segments', key: 'nav.segments', permission: 'contacts.read' },
    ],
  },
  {
    group: 'nav.groupSending',
    items: [
      { to: '/broadcasts', key: 'nav.broadcasts', permission: 'broadcasts.read' },
      { to: '/automations', key: 'nav.automations', permission: 'automations.read' },
      { to: '/templates', key: 'nav.templates', permission: 'templates.read' },
      { to: '/transactional', key: 'nav.transactional', permission: 'transactional.read' },
      { to: '/messages', key: 'nav.messages', permission: 'analytics.read' },
      { to: '/sending-health', key: 'nav.sendingHealth', permission: 'analytics.read' },
      { to: '/domains', key: 'nav.domains', permission: 'settings.read' },
      { to: '/senders', key: 'nav.senders', permission: 'settings.read' },
      { to: '/files', key: 'nav.files', permission: 'templates.read' },
    ],
  },
  {
    group: 'nav.groupWorkspace',
    items: [
      { to: '/ai', key: 'nav.ai', permission: 'settings.read' },
      { to: '/webhooks', key: 'nav.webhooks', permission: 'webhooks.read' },
      { to: '/retention', key: 'nav.retention', permission: 'settings.read' },
      { to: '/api-keys', key: 'nav.apiKeys', permission: 'settings.write' },
      { to: '/audit-log', key: 'nav.auditLog', permission: 'settings.read' },
    ],
  },
  {
    group: 'nav.groupAccount',
    items: [
      { to: '/workspaces', key: 'nav.workspaces', ownerOnly: true },
      { to: '/members', key: 'nav.members', ownerOnly: true },
      { to: '/brand', key: 'nav.brand', ownerOnly: true },
      { to: '/plano', key: 'nav.plan' },
      { to: '/me', key: 'nav.me' },
    ],
  },
];

const DISMISSED_KEY = 'argos.announcements.dismissed';

function readDismissed(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    await api.request('DELETE', '/console-api/session').catch(() => undefined);
    api.setCsrfToken(null);
    api.setHeader(WORKSPACE_HEADER, null);
    queryClient.clear();
    await navigate({ to: '/login' });
  };
}

function Announcements() {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(readDismissed);
  const query = useQuery({
    queryKey: ['announcements'],
    queryFn: () => api.request<{ data: Announcement[] }>('GET', '/console-api/announcements'),
    refetchInterval: 5 * 60_000,
  });
  const visible = (query.data?.data ?? []).filter((a) => a.severity === 'critical' || !dismissed.includes(a.id));
  if (visible.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {visible.map((a) => (
        <Alert key={a.id} tone={a.severity === 'critical' ? 'error' : a.severity === 'warning' ? 'warning' : 'info'}>
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="font-medium">{a.title}</p>
              <p className="whitespace-pre-line text-sm">{a.body}</p>
            </div>
            {a.severity !== 'critical' && (
              <button
                type="button"
                className="shrink-0 text-xs underline"
                onClick={() => {
                  const next = [...dismissed, a.id];
                  setDismissed(next);
                  try {
                    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next.slice(-50)));
                  } catch {
                    // sem localStorage: some só nesta visita
                  }
                }}
              >
                {t('announcements.dismiss')}
              </button>
            )}
          </div>
        </Alert>
      ))}
    </div>
  );
}

/** Tela de bloqueio da conta suspensa: fatura, PIX, boleto e exportação de dados. */
function LockedPage({ session, account }: { session: SessionInfo; account: AccountState }) {
  const { t } = useTranslation();
  const logout = useLogout();
  const [copied, setCopied] = useState(false);
  const invoice = account.suspension?.open_invoice ?? null;

  async function copyPix() {
    if (!invoice?.pix_copy_paste) return;
    await navigator.clipboard.writeText(invoice.pix_copy_paste);
    setCopied(true);
  }

  return (
    <AuthShell>
      <Card className="flex flex-col gap-4" data-testid="lock-screen">
        <h1 className="text-xl font-semibold">{t('locked.title')}</h1>
        <p className="text-sm text-slate-600">{t('locked.intro')}</p>
        {invoice ? (
          <>
            <div>
              <p className="text-sm text-slate-500">{t('locked.amount')}</p>
              <p className="text-3xl font-semibold" data-testid="lock-amount">
                {formatBRL(invoice.amount_cents)}
              </p>
              <p className="text-sm text-slate-500">{t('locked.dueDate', { date: formatDate(invoice.due_date) })}</p>
            </div>
            {invoice.pix_qr_code_png_base64 && (
              <img
                className="mx-auto h-48 w-48"
                alt={t('locked.qrAlt')}
                src={`data:image/png;base64,${invoice.pix_qr_code_png_base64}`}
              />
            )}
            {invoice.pix_copy_paste && (
              <div className="flex flex-col gap-2">
                <p className="text-sm font-medium">{t('locked.pix')}</p>
                <code className="break-all rounded bg-slate-100 p-2 text-xs">{invoice.pix_copy_paste}</code>
                <Button variant="secondary" onClick={() => void copyPix()}>
                  {copied ? t('locked.copied') : t('locked.copy')}
                </Button>
              </div>
            )}
            <a
              className="text-center font-medium text-brand-700 underline"
              href={invoice.invoice_url}
              target="_blank"
              rel="noreferrer"
            >
              {t('locked.payInvoice')}
            </a>
            {invoice.boleto_url && (
              <a
                className="text-center text-sm text-brand-700 underline"
                href={invoice.boleto_url}
                target="_blank"
                rel="noreferrer"
              >
                {t('locked.boleto')}
              </a>
            )}
          </>
        ) : (
          <Alert tone="error">{t('locked.noInvoice')}</Alert>
        )}
        <p className="text-xs text-slate-500">{t('locked.afterPayment')}</p>
        <Button
          variant="secondary"
          onClick={() => {
            window.location.reload();
          }}
        >
          {t('locked.reload')}
        </Button>
        {session.user.role === 'owner' && (
          <div className="flex flex-col gap-1 border-t border-slate-200 pt-3">
            <a className="text-sm text-brand-700 underline" href="/console-api/data-export" download>
              {t('locked.export')}
            </a>
            <p className="text-xs text-slate-500">{t('locked.exportHint')}</p>
          </div>
        )}
        <Button variant="secondary" onClick={() => void logout()}>
          {t('nav.logout')}
        </Button>
      </Card>
    </AuthShell>
  );
}

export function Layout() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const logout = useLogout();
  const session = useQuery(sessionQuery);
  const account = useQuery({
    queryKey: ['account'],
    queryFn: () => api.request<AccountState>('GET', '/console-api/account'),
    refetchInterval: 60_000,
  });
  const [selected, setSelected] = useState<string | null>(storedWorkspace);

  const value = useMemo<ConsoleContextValue | null>(() => {
    if (!session.data) return null;
    const data = session.data;
    const workspace = data.workspaces.find((w) => w.id === selected) ?? data.workspaces[0] ?? null;
    // Definido antes de qualquer consulta das páginas (elas rodam depois deste render).
    api.setHeader(WORKSPACE_HEADER, workspace?.id ?? null);
    return {
      session: data,
      workspace,
      isOwner: data.user.role === 'owner',
      selectWorkspace: (id: string) => {
        storeWorkspace(id);
        setSelected(id);
      },
      can: (permission: Permission) => (workspace ? hasPermission(workspace.permissions, permission) : false),
    };
  }, [session.data, selected]);

  if (!value || (!account.data && !account.error)) return <AuthShell>{t('common.loading')}</AuthShell>;
  if (account.data?.suspended) return <LockedPage session={value.session} account={account.data} />;
  if (value.session.needs_totp_setup)
    return (
      <AuthShell>
        <Alert tone="warning">{t('totp.requiredByOwner')}</Alert>
        <TotpSetup onDone={() => void queryClient.invalidateQueries({ queryKey: ['session'] })} />
      </AuthShell>
    );

  const { session: data, workspace, isOwner, can } = value;

  return (
    <ConsoleContext.Provider value={value}>
      <div className="flex min-h-screen">
        <aside className="flex w-60 shrink-0 flex-col border-r border-slate-200 bg-white p-4">
          <p className="flex items-center gap-2 text-lg font-semibold text-brand-700">
            <BrandLogo className="h-7 w-auto" />
            {t('app.name')}
          </p>
          <p className="mb-4 truncate text-xs text-slate-500">{data.account?.display_name}</p>
          {data.workspaces.length > 0 && (
            <label className="mb-4 flex flex-col gap-1 text-xs text-slate-500">
              {t('nav.workspace')}
              <select
                className="rounded-md border border-slate-300 px-2 py-1.5 text-sm text-slate-900"
                value={workspace?.id ?? ''}
                onChange={(event) => {
                  value.selectWorkspace(event.target.value);
                }}
              >
                {data.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <nav className="flex flex-col gap-4">
            {NAV.map((group) => {
              const items = group.items.filter(
                (item) => (!item.ownerOnly || isOwner) && (!item.permission || can(item.permission)),
              );
              if (items.length === 0) return null;
              return (
                <div key={group.group} className="flex flex-col gap-1">
                  <p className="px-3 text-xs font-medium uppercase text-slate-400">{t(group.group)}</p>
                  {items.map((item) => (
                    <Link
                      key={item.to}
                      to={item.to}
                      activeOptions={{ exact: item.to === '/' }}
                      className="rounded-md px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
                      activeProps={{ className: 'bg-brand-50 font-medium text-brand-700' }}
                    >
                      {t(item.key)}
                    </Link>
                  ))}
                </div>
              );
            })}
          </nav>
          <div className="mt-auto flex flex-col gap-1 border-t border-slate-200 pt-4 text-sm">
            <span className="font-medium">{data.user.name}</span>
            <span className="truncate text-xs text-slate-500">{data.user.email}</span>
            <Button className="mt-2" variant="secondary" onClick={() => void logout()}>
              {t('nav.logout')}
            </Button>
          </div>
        </aside>
        <main className="flex min-w-0 flex-1 flex-col gap-4 p-8">
          {data.impersonator && (
            <Alert tone="warning">
              {t('support.banner', { name: data.impersonator.name, reason: data.impersonator.reason })}
            </Alert>
          )}
          <Announcements />
          {!workspace && <Alert tone="warning">{t('nav.noWorkspace')}</Alert>}
          <div>
            <Outlet />
          </div>
        </main>
      </div>
      {workspace && <AssistantLauncher />}
    </ConsoleContext.Provider>
  );
}
