import { Alert, Button, Card, TextField } from '@argos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ErrorAlert } from '../components.tsx';

type Step =
  | { kind: 'password' }
  | { kind: 'setup'; secret: string; qrSvg: string }
  | { kind: 'verify' }
  | { kind: 'recovery-codes'; codes: string[] };

/** Login em etapas: senha → (configurar) TOTP → códigos de recuperação na primeira vez. */
export function LoginPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    await queryClient.invalidateQueries({ queryKey: ['session'] });
    await navigate({ to: '/' });
  }

  function submitPassword(event: SyntheticEvent) {
    event.preventDefault();
    void run(async () => {
      const result = await api.request<{ next: 'totp_setup' | 'totp_verify'; csrf_token: string }>(
        'POST',
        '/api/auth/login',
        { email, password },
      );
      api.setCsrfToken(result.csrf_token);
      if (result.next === 'totp_verify') {
        setStep({ kind: 'verify' });
        return;
      }
      const setup = await api.request<{ secret: string; qr_svg: string }>('POST', '/api/auth/totp/setup');
      setStep({ kind: 'setup', secret: setup.secret, qrSvg: setup.qr_svg });
    });
  }

  function submitCode(event: SyntheticEvent) {
    event.preventDefault();
    void run(async () => {
      const body = useRecovery ? { recovery_code: code.trim() } : { code: code.trim() };
      const result = await api.request<{ recovery_codes: string[] | null; csrf_token: string }>(
        'POST',
        '/api/auth/totp/verify',
        body,
      );
      api.setCsrfToken(result.csrf_token);
      if (result.recovery_codes) setStep({ kind: 'recovery-codes', codes: result.recovery_codes });
      else await finish();
    });
  }

  const codeForm = (
    <form className="flex flex-col gap-4" onSubmit={submitCode}>
      <TextField
        label={useRecovery ? t('login.recoveryCode') : t('login.code')}
        inputMode={useRecovery ? 'text' : 'numeric'}
        autoComplete="one-time-code"
        required
        autoFocus
        value={code}
        onChange={(event) => {
          setCode(event.target.value);
        }}
      />
      <ErrorAlert error={error} />
      <Button type="submit" disabled={busy}>
        {t('login.verify')}
      </Button>
      {step.kind === 'verify' && (
        <button
          type="button"
          className="text-sm text-brand-700 underline"
          onClick={() => {
            setUseRecovery(!useRecovery);
            setCode('');
          }}
        >
          {useRecovery ? t('login.useTotp') : t('login.useRecovery')}
        </button>
      )}
    </form>
  );

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 p-6">
      <p className="text-center text-2xl font-semibold text-brand-700">
        {t('app.name')} <span className="text-base font-normal text-slate-500">{t('app.area')}</span>
      </p>
      <Card className="flex flex-col gap-4">
        {step.kind === 'password' && (
          <form className="flex flex-col gap-4" onSubmit={submitPassword}>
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
            <ErrorAlert error={error} />
            <Button type="submit" disabled={busy}>
              {t('login.submit')}
            </Button>
          </form>
        )}

        {step.kind === 'setup' && (
          <>
            <h1 className="text-xl font-semibold">{t('login.setupTitle')}</h1>
            <p className="text-sm text-slate-600">{t('login.setupIntro')}</p>
            <img
              className="mx-auto h-48 w-48"
              alt={t('login.qrAlt')}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(step.qrSvg)}`}
            />
            <p className="text-xs text-slate-500">
              {t('login.manualSecret')} <code className="font-mono break-all">{step.secret}</code>
            </p>
            {codeForm}
          </>
        )}

        {step.kind === 'verify' && (
          <>
            <h1 className="text-xl font-semibold">{t('login.verifyTitle')}</h1>
            <p className="text-sm text-slate-600">{t('login.verifyIntro')}</p>
            {codeForm}
          </>
        )}

        {step.kind === 'recovery-codes' && (
          <>
            <h1 className="text-xl font-semibold">{t('login.recoveryTitle')}</h1>
            <Alert tone="warning">{t('login.recoveryIntro')}</Alert>
            <ul className="grid grid-cols-2 gap-2 font-mono text-sm">
              {step.codes.map((recovery) => (
                <li key={recovery} className="rounded bg-slate-100 px-2 py-1 text-center">
                  {recovery}
                </li>
              ))}
            </ul>
            <Button onClick={() => void finish()}>{t('login.recoveryDone')}</Button>
          </>
        )}
      </Card>
    </main>
  );
}
