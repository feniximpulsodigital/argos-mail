import { Button, TextField } from '@argos/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type SessionWorkspace, type Workspace } from '../api.ts';
import { ErrorAlert, PageHeader, Section } from '../components.tsx';
import { useConsole } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';

function WorkspaceSettings({ workspace }: { workspace: SessionWorkspace }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: workspace.name,
    audit_retention_days: String(workspace.audit_retention_days),
    turnstile_site_key: workspace.turnstile_site_key ?? '',
    turnstile_secret: '',
  });
  const save = useMutation({
    mutationFn: () =>
      api.request<Workspace>('PATCH', `/console-api/workspaces/${workspace.id}`, {
        name: form.name,
        audit_retention_days: Number.parseInt(form.audit_retention_days, 10),
        turnstile_site_key: form.turnstile_site_key.trim() === '' ? null : form.turnstile_site_key,
        // Segredo vazio mantém o atual; para remover o captcha, apague a chave do site.
        ...(form.turnstile_secret.trim() !== '' ? { turnstile_secret: form.turnstile_secret } : {}),
        ...(form.turnstile_site_key.trim() === '' ? { turnstile_secret: null } : {}),
      }),
    onSuccess: async () => {
      setForm({ ...form, turnstile_secret: '' });
      await queryClient.invalidateQueries({ queryKey: ['session'] });
    },
  });
  return (
    <Section title={workspace.name}>
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <TextField
          label={t('workspaces.name')}
          required
          value={form.name}
          onChange={(event) => {
            setForm({ ...form, name: event.target.value });
          }}
        />
        <TextField
          label={t('workspaces.retention')}
          hint={t('workspaces.retentionHint')}
          type="number"
          min={30}
          max={3650}
          required
          value={form.audit_retention_days}
          onChange={(event) => {
            setForm({ ...form, audit_retention_days: event.target.value });
          }}
        />
        <TextField
          label={t('workspaces.turnstileSiteKey')}
          hint={t('workspaces.turnstileHint')}
          value={form.turnstile_site_key}
          onChange={(event) => {
            setForm({ ...form, turnstile_site_key: event.target.value });
          }}
        />
        <TextField
          label={t('workspaces.turnstileSecret')}
          hint={workspace.turnstile_configured ? t('workspaces.secretSaved') : t('workspaces.secretMissing')}
          type="password"
          autoComplete="off"
          value={form.turnstile_secret}
          onChange={(event) => {
            setForm({ ...form, turnstile_secret: event.target.value });
          }}
        />
        <p className="text-xs text-slate-500 md:col-span-2">
          {t('workspaces.createdAt', { date: formatDateTime(workspace.created_at) })}
        </p>
        <div className="md:col-span-2">
          <ErrorAlert error={save.error} />
          {save.isSuccess && <p className="text-sm text-green-700">{t('common.saved')}</p>}
        </div>
        <div>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

export function WorkspacesPage() {
  const { t } = useTranslation();
  const { session, selectWorkspace } = useConsole();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api.request<Workspace>('POST', '/console-api/workspaces', { name }),
    onSuccess: async (created) => {
      setName('');
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      selectWorkspace(created.id);
    },
  });
  return (
    <>
      <PageHeader title={t('workspaces.title')} intro={t('workspaces.intro')} />
      <div className="flex flex-col gap-4">
        <Section title={t('workspaces.new')}>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <TextField
              label={t('workspaces.name')}
              required
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
            <Button type="submit" disabled={create.isPending}>
              {t('common.create')}
            </Button>
          </form>
          <div className="mt-2">
            <ErrorAlert error={create.error} />
          </div>
        </Section>
        {session.workspaces.map((w) => (
          <WorkspaceSettings key={`${w.id}-${w.name}`} workspace={w} />
        ))}
      </div>
    </>
  );
}
