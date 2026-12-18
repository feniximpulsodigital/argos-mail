import { Button } from '@argos/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

type Status = { kind: 'idle' } | { kind: 'ok'; version: string } | { kind: 'error' };

export function App() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>({ kind: 'idle' });

  async function checkStatus() {
    try {
      const response = await fetch('/health');
      const body = (await response.json()) as { version?: string };
      setStatus(response.ok ? { kind: 'ok', version: body.version ?? '?' } : { kind: 'error' });
    } catch {
      setStatus({ kind: 'error' });
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-4 p-8">
      <h1 className="text-3xl font-semibold">{t('app.name')}</h1>
      <p className="text-lg font-medium">{t('app.underConstruction')}</p>
      <p className="text-slate-600">{t('app.description')}</p>
      <div className="flex items-center gap-4">
        <Button onClick={() => void checkStatus()}>{t('app.checkStatus')}</Button>
        {status.kind === 'ok' && (
          <span className="text-green-700">{t('app.statusOk', { version: status.version })}</span>
        )}
        {status.kind === 'error' && <span className="text-red-700">{t('app.statusError')}</span>}
      </div>
    </main>
  );
}
