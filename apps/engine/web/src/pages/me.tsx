import { Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type SessionRow } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import { TotpSetup } from './auth.tsx';

function TwoFactor() {
  const { t } = useTranslation();
  const { session } = useConsole();
  const queryClient = useQueryClient();
  const [settingUp, setSettingUp] = useState(false);
  const [code, setCode] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['session'] });
  const disable = useMutation({
    mutationFn: () => api.request('DELETE', '/console-api/totp', { code }),
    onSuccess: async () => {
      setCode('');
      await refresh();
    },
  });
  if (settingUp)
    return (
      <TotpSetup
        onDone={() => {
          setSettingUp(false);
          void refresh();
        }}
      />
    );
  return (
    <Section title={t('me.totp')}>
      {session.totp_enabled ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm">
            <Badge tone="success">{t('me.totpOn')}</Badge>
          </p>
          {session.require_totp ? (
            <p className="text-sm text-slate-500">{t('me.totpRequired')}</p>
          ) : (
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                disable.mutate();
              }}
            >
              <TextField
                label={t('totp.code')}
                inputMode="numeric"
                pattern="\d{6}"
                required
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                }}
              />
              <Button type="submit" variant="danger" disabled={disable.isPending}>
                {t('me.totpDisable')}
              </Button>
            </form>
          )}
          <ErrorAlert error={disable.error} />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-slate-600">{t('me.totpOffIntro')}</p>
          <div>
            <Button
              onClick={() => {
                setSettingUp(true);
              }}
            >
              {t('me.totpEnable')}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}

function Sessions() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api.request<{ data: SessionRow[] }>('GET', '/console-api/sessions'),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/console-api/sessions/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  });
  return (
    <Section title={t('me.sessions')}>
      <ErrorAlert error={sessions.error ?? revoke.error} />
      <Table head={[t('me.device'), t('me.ip'), t('me.lastSeen'), '']}>
        {(sessions.data?.data ?? []).map((s) => (
          <tr key={s.id}>
            <Cell className="max-w-xs truncate text-xs">
              {s.user_agent ?? '—'}
              {s.current && (
                <span className="ml-2">
                  <Badge tone="info">{t('me.thisSession')}</Badge>
                </span>
              )}
              {s.support && (
                <span className="ml-2">
                  <Badge tone="warning">{t('me.supportSession')}</Badge>
                </span>
              )}
            </Cell>
            <Cell className="text-xs">{s.ip ?? '—'}</Cell>
            <Cell className="text-xs">{formatDateTime(s.last_seen_at)}</Cell>
            <Cell>
              {!s.current && (
                <ConfirmButton
                  label={t('me.revoke')}
                  busy={revoke.isPending}
                  onConfirm={() => {
                    revoke.mutate(s.id);
                  }}
                />
              )}
            </Cell>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

function AccountSecurity() {
  const { t } = useTranslation();
  const { session } = useConsole();
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (value: boolean) => api.request('PUT', '/console-api/security', { require_totp: value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session'] }),
  });
  return (
    <Section title={t('me.accountSecurity')}>
      <div className="flex flex-col gap-4">
        <Checkbox
          label={t('me.requireTotp')}
          hint={t('me.requireTotpHint')}
          checked={session.require_totp}
          onChange={(checked) => {
            toggle.mutate(checked);
          }}
        />
        <ErrorAlert error={toggle.error} />
        <div className="border-t border-slate-200 pt-4">
          <a className="text-sm font-medium text-brand-700 underline" href="/console-api/data-export" download>
            {t('me.dataExport')}
          </a>
          <p className="text-xs text-slate-500">{t('me.dataExportHint')}</p>
        </div>
      </div>
    </Section>
  );
}

export function MePage() {
  const { t } = useTranslation();
  const { session, isOwner } = useConsole();
  return (
    <>
      <PageHeader title={t('me.title')} intro={t('me.intro', { email: session.user.email })} />
      <div className="grid gap-4 lg:grid-cols-2">
        <TwoFactor />
        {isOwner && <AccountSecurity />}
        <div className="lg:col-span-2">
          <Sessions />
        </div>
      </div>
    </>
  );
}
