/**
 * Telas sem sessão ativa: entrar (senha ou código por email), 2FA (configurar ou verificar),
 * ativação da conta pelo link do convite e entrada do suporte da plataforma.
 */
import { BrandLogo } from '../brand.tsx';
import { Alert, Button, Card, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, sessionQuery, type IssuedSession } from '../api.ts';
import { ErrorAlert, problemMessage } from '../components.tsx';
import { takeReturnTo } from '../ai-api.ts';

export function AuthShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 p-6">
      <div className="flex justify-center">
        <BrandLogo className="h-12 w-auto" />
      </div>
      <p className="text-center text-2xl font-semibold text-brand-700">{t('app.name')}</p>
      {children}
    </main>
  );
}

function hashToken(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get('token');
}

/** Depois de entrar: limpa o cache da sessão e abre o console. */
function useEnterConsole() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    queryClient.removeQueries({ queryKey: ['session'] });
    window.history.replaceState(null, '', window.location.pathname);
    // Veio do consentimento de uma IA (OAuth): volta para lá.
    const back = takeReturnTo();
    if (back) {
      window.location.assign(back);
      return;
    }
    await navigate({ to: '/' });
  };
}

/** Configuração do app autenticador: QR, segredo, primeiro código e códigos de recuperação. */
export function TotpSetup({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const setup = useQuery({
    queryKey: ['totp-setup'],
    queryFn: () =>
      api.request<{ secret: string; otpauth_uri: string; qr_svg: string }>('POST', '/console-api/totp/setup'),
    staleTime: Infinity,
    gcTime: 0,
  });
  const verify = useMutation({
    mutationFn: () =>
      api.request<{ ok: true; recovery_codes: string[] | null }>('POST', '/console-api/totp/verification', { code }),
  });

  const recovery = verify.data?.recovery_codes;
  if (recovery && recovery.length > 0) {
    return (
      <Card className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">{t('totp.recoveryTitle')}</h1>
        <p className="text-sm text-slate-600">{t('totp.recoveryIntro')}</p>
        <ul className="grid grid-cols-2 gap-2 font-mono text-sm">
          {recovery.map((item) => (
            <li key={item} className="rounded bg-slate-100 px-2 py-1 text-center">
              {item}
            </li>
          ))}
        </ul>
        <Button onClick={onDone}>{t('totp.recoveryDone')}</Button>
      </Card>
    );
  }

  return (
    <Card className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">{t('totp.setupTitle')}</h1>
      <p className="text-sm text-slate-600">{t('totp.setupIntro')}</p>
      <ErrorAlert error={setup.error} />
      {setup.data && (
        <>
          {/* SVG gerado pelo próprio servidor (biblioteca de QR), sem dado do usuário. */}
          <div className="mx-auto w-56" dangerouslySetInnerHTML={{ __html: setup.data.qr_svg }} />
          <p className="text-xs text-slate-500">{t('totp.manualKey')}</p>
          <code className="break-all rounded bg-slate-100 p-2 text-center text-sm">{setup.data.secret}</code>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              verify.mutate(undefined, {
                onSuccess: (result) => {
                  if (!result.recovery_codes || result.recovery_codes.length === 0) onDone();
                },
              });
            }}
          >
            <TextField
              label={t('totp.code')}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              required
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
              }}
            />
            <ErrorAlert error={verify.error} />
            <Button type="submit" disabled={verify.isPending}>
              {t('totp.verifyAndEnter')}
            </Button>
          </form>
        </>
      )}
    </Card>
  );
}

/** Segunda etapa do login: código do app ou um código de recuperação. */
function TotpVerify({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState('');
  const verify = useMutation({
    mutationFn: () =>
      api.request('POST', '/console-api/totp/verification', useRecovery ? { recovery_code: value } : { code: value }),
    onSuccess: onDone,
  });
  return (
    <Card className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">{t('totp.verifyTitle')}</h1>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          verify.mutate();
        }}
      >
        <TextField
          label={useRecovery ? t('totp.recoveryCode') : t('totp.code')}
          autoComplete="one-time-code"
          required
          autoFocus
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <ErrorAlert error={verify.error} />
        <Button type="submit" disabled={verify.isPending}>
          {t('totp.verifyAndEnter')}
        </Button>
      </form>
      <button
        type="button"
        className="text-sm text-brand-700 underline"
        onClick={() => {
          setUseRecovery(!useRecovery);
          setValue('');
        }}
      >
        {useRecovery ? t('totp.useApp') : t('totp.useRecovery')}
      </button>
    </Card>
  );
}

type LoginStep = 'credentials' | 'code' | 'totp_setup' | 'totp_verify';

export function LoginPage() {
  const { t } = useTranslation();
  const enter = useEnterConsole();
  const navigate = useNavigate();
  const [step, setStep] = useState<LoginStep>('credentials');
  const [withCode, setWithCode] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const existing = useQuery({ ...sessionQuery, staleTime: 0 });

  useEffect(() => {
    if (!existing.data) return;
    if (existing.data.stage === 'active') {
      const back = takeReturnTo();
      if (back) window.location.assign(back);
      else void navigate({ to: '/' });
    } else setStep(existing.data.totp_enabled ? 'totp_verify' : 'totp_setup');
  }, [existing.data, navigate]);

  const after = async (issued: IssuedSession) => {
    if (issued.next === 'done') await enter();
    else setStep(issued.next);
  };

  const login = useMutation({
    mutationFn: () =>
      api.request<IssuedSession>(
        'POST',
        '/console-api/session',
        step === 'code' ? { email, code } : { email, password },
      ),
    onSuccess: after,
  });
  const requestCode = useMutation({
    mutationFn: () => api.request('POST', '/console-api/login-codes', { email }),
    onSuccess: () => {
      setStep('code');
    },
  });

  if (step === 'totp_setup')
    return (
      <AuthShell>
        <TotpSetup onDone={() => void enter()} />
      </AuthShell>
    );
  if (step === 'totp_verify')
    return (
      <AuthShell>
        <TotpVerify onDone={() => void enter()} />
      </AuthShell>
    );

  function submit(event: SyntheticEvent) {
    event.preventDefault();
    if (withCode && step === 'credentials') requestCode.mutate();
    else login.mutate();
  }

  return (
    <AuthShell>
      <Card className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">{t('login.title')}</h1>
        <form className="flex flex-col gap-4" onSubmit={submit}>
          <TextField
            label={t('login.email')}
            type="email"
            autoComplete="username"
            required
            value={email}
            disabled={step === 'code'}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
          {step === 'code' ? (
            <>
              <Alert tone="info">{t('login.codeSent', { email })}</Alert>
              <TextField
                label={t('login.code')}
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                required
                autoFocus
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                }}
              />
            </>
          ) : (
            !withCode && (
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
            )
          )}
          <ErrorAlert error={login.error ?? requestCode.error} />
          <Button type="submit" disabled={login.isPending || requestCode.isPending}>
            {withCode && step === 'credentials' ? t('login.sendCode') : t('login.submit')}
          </Button>
        </form>
        <button
          type="button"
          className="text-sm text-brand-700 underline"
          onClick={() => {
            setWithCode(!withCode);
            setStep('credentials');
            setCode('');
          }}
        >
          {withCode ? t('login.usePassword') : t('login.useCode')}
        </button>
      </Card>
    </AuthShell>
  );
}

export function ActivatePage() {
  const { t } = useTranslation();
  const enter = useEnterConsole();
  const [token] = useState(hashToken);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const [needsTotp, setNeedsTotp] = useState(false);
  const activate = useMutation({
    mutationFn: () => api.request<IssuedSession>('POST', '/console-api/activation', { token, password }),
    onSuccess: async (issued) => {
      if (issued.next === 'totp_setup') setNeedsTotp(true);
      else await enter();
    },
  });

  if (needsTotp)
    return (
      <AuthShell>
        <TotpSetup onDone={() => void enter()} />
      </AuthShell>
    );

  return (
    <AuthShell>
      <Card className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">{t('activate.title')}</h1>
        {!token ? (
          <Alert tone="error">{t('activate.missingToken')}</Alert>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              setMismatch(password !== confirm);
              if (password === confirm) activate.mutate();
            }}
          >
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
            {mismatch && <Alert tone="error">{t('activate.mismatch')}</Alert>}
            <ErrorAlert error={activate.error} />
            <Button type="submit" disabled={activate.isPending}>
              {t('activate.submit')}
            </Button>
          </form>
        )}
      </Card>
    </AuthShell>
  );
}

/** Entrada do suporte da plataforma pelo link de uso único gerado no painel do master. */
export function SupportEntryPage() {
  const { t } = useTranslation();
  const enter = useEnterConsole();
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // O link vale uma vez: o StrictMode do React roda o efeito duas vezes em dev.
    if (started.current) return;
    started.current = true;
    const token = hashToken();
    if (!token) {
      setError(t('support.missingToken'));
      return;
    }
    api
      .request('POST', '/console-api/support-session', { token })
      .then(() => enter())
      .catch((err: unknown) => {
        setError(problemMessage(err, t('common.unexpectedError')));
      });
  }, [enter, t]);
  return (
    <AuthShell>
      <Card className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">{t('support.title')}</h1>
        {error ? <Alert tone="error">{error}</Alert> : <p className="text-sm">{t('common.loading')}</p>}
      </Card>
    </AuthShell>
  );
}
