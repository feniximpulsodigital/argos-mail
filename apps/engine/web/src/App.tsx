import { formatBRL } from '@argos/shared/money';
import { Alert, ApiError, Button, Card, createApiClient, TextField } from '@argos/ui';
import { useEffect, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Console mínimo da Fase 2: ativação da conta do owner, login e página inicial. O console completo
 * (rotas, menus, módulos) chega na Fase 4.
 */
const api = createApiClient({ csrfHeader: 'x-argos-csrf' });

interface ConsoleUser {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
}

interface SessionResponse {
  user: ConsoleUser;
  csrf_token: string;
}

interface OpenInvoice {
  amount_cents: number;
  due_date: string;
  invoice_url: string;
  pix_copy_paste?: string;
  pix_qr_code_png_base64?: string;
  boleto_url?: string;
}

interface AccountResponse {
  suspended: boolean;
  suspension: { reason: string; since: string; open_invoice: OpenInvoice | null } | null;
}

function brDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  return `${day ?? ''}/${month ?? ''}/${year ?? ''}`;
}

function navigate(path: string) {
  window.history.replaceState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const update = () => {
      setPath(window.location.pathname);
    };
    window.addEventListener('popstate', update);
    return () => {
      window.removeEventListener('popstate', update);
    };
  }, []);
  return path;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? (error.problem.detail ?? error.problem.title) : fallback;
}

function Shell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 p-6">
      <p className="text-center text-2xl font-semibold text-brand-700">{t('app.name')}</p>
      {children}
    </main>
  );
}

function ActivatePage() {
  const { t } = useTranslation();
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError(t('activate.mismatch'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.request('POST', '/console-api/activation', { token, password });
      navigate('/');
    } catch (err) {
      setError(errorMessage(err, t('common.unexpectedError')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <Card className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">{t('activate.title')}</h1>
        {!token ? (
          <Alert tone="error">{t('activate.missingToken')}</Alert>
        ) : (
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
            <p className="text-sm text-slate-600">{t('activate.intro')}</p>
            <TextField
              label={t('activate.password')}
              hint={t('activate.passwordHint')}
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
            <TextField
              label={t('activate.confirm')}
              type="password"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(event) => {
                setConfirm(event.target.value);
              }}
            />
            {error && <Alert tone="error">{error}</Alert>}
            <Button type="submit" disabled={busy}>
              {t('activate.submit')}
            </Button>
          </form>
        )}
      </Card>
    </Shell>
  );
}

function LoginPage() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.request('POST', '/console-api/session', { email, password });
      navigate('/');
    } catch (err) {
      setError(errorMessage(err, t('common.unexpectedError')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <Card>
        <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
          <h1 className="text-xl font-semibold">{t('login.title')}</h1>
          <TextField
            label={t('login.email')}
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
          <TextField
            label={t('login.password')}
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
          {error && <Alert tone="error">{error}</Alert>}
          <Button type="submit" disabled={busy}>
            {t('login.submit')}
          </Button>
        </form>
      </Card>
    </Shell>
  );
}

/** Tela de bloqueio da conta suspensa (seção 4.4): fatura, PIX, boleto e exportação de dados. */
function LockedPage({
  session,
  account,
  onLogout,
}: {
  session: SessionResponse;
  account: AccountResponse;
  onLogout: () => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const invoice = account.suspension?.open_invoice ?? null;

  async function copyPix() {
    if (!invoice?.pix_copy_paste) return;
    await navigator.clipboard.writeText(invoice.pix_copy_paste);
    setCopied(true);
  }

  return (
    <Shell>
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
              <p className="text-sm text-slate-500">{t('locked.dueDate', { date: brDate(invoice.due_date) })}</p>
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
        <Button variant="secondary" onClick={onLogout}>
          {t('home.logout')}
        </Button>
      </Card>
    </Shell>
  );
}

function HomePage() {
  const { t } = useTranslation();
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [account, setAccount] = useState<AccountResponse | null>(null);

  useEffect(() => {
    api
      .request<SessionResponse>('GET', '/console-api/session')
      .then(async (response) => {
        api.setCsrfToken(response.csrf_token);
        setAccount(await api.request<AccountResponse>('GET', '/console-api/account'));
        setSession(response);
      })
      .catch(() => {
        navigate('/login');
      });
  }, []);

  async function logout() {
    await api.request('DELETE', '/console-api/session');
    api.setCsrfToken(null);
    navigate('/login');
  }

  if (!session || !account) return <Shell>{t('common.loading')}</Shell>;
  if (account.suspended) return <LockedPage session={session} account={account} onLogout={() => void logout()} />;
  return (
    <Shell>
      <Card className="flex flex-col gap-3">
        <h1 className="text-xl font-semibold">{t('home.greeting', { name: session.user.name })}</h1>
        <p className="text-sm text-slate-600">{t('home.intro')}</p>
        <p className="text-xs text-slate-500">{t('home.signedInAs', { email: session.user.email })}</p>
        <Button variant="secondary" onClick={() => void logout()}>
          {t('home.logout')}
        </Button>
      </Card>
    </Shell>
  );
}

export function App() {
  const path = usePath();
  if (path === '/activate') return <ActivatePage />;
  if (path === '/login') return <LoginPage />;
  return <HomePage />;
}
