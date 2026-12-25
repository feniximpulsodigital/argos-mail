import { Alert, Button, Card, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  rememberReturnTo,
  type AiConnection,
  type AiModels,
  type AiProviderId,
  type AiSettings,
  type ConsentInfo,
} from '../ai-api.ts';
import { api, sessionQuery, type Permission } from '../api.ts';
import {
  Cell,
  Checkbox,
  ConfirmButton,
  Empty,
  ErrorAlert,
  PageHeader,
  problemMessage,
  Section,
  Table,
} from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import { AuthShell } from './auth.tsx';
import { PermissionMatrix } from './api-keys.tsx';

function CopyField({ value, testId }: { value: string; testId?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <code className="flex-1 break-all rounded bg-slate-100 px-2 py-1.5 text-sm" data-testid={testId}>
        {value}
      </code>
      <Button
        variant="secondary"
        onClick={() => {
          void navigator.clipboard.writeText(value).then(() => {
            setCopied(true);
          });
        }}
      >
        {copied ? t('ai.copied') : t('ai.copy')}
      </Button>
    </div>
  );
}

function ConnectSection({ settings }: { settings: AiSettings }) {
  const { t } = useTranslation();
  const url = settings.mcp.url;
  const cursorConfig = JSON.stringify(
    { mcpServers: { 'argos-mail': { url, headers: { Authorization: 'Bearer am_...' } } } },
    null,
    2,
  );
  return (
    <Section title={t('ai.connectTitle')}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-slate-600">{t('ai.connectIntro')}</p>
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">{t('ai.mcpUrl')}</p>
          <CopyField value={url} testId="mcp-url" />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <Card className="flex flex-col gap-2">
            <p className="font-medium">{t('ai.clients.claudeAi.title')}</p>
            <p className="text-sm text-slate-600">{t('ai.clients.claudeAi.steps')}</p>
          </Card>
          <Card className="flex flex-col gap-2">
            <p className="font-medium">{t('ai.clients.chatgpt.title')}</p>
            <p className="text-sm text-slate-600">{t('ai.clients.chatgpt.steps')}</p>
          </Card>
          <Card className="flex flex-col gap-2">
            <p className="font-medium">{t('ai.clients.claudeCode.title')}</p>
            <p className="text-sm text-slate-600">{t('ai.clients.claudeCode.steps')}</p>
            <CopyField value={`claude mcp add --transport http argos-mail ${url}`} />
          </Card>
          <Card className="flex flex-col gap-2">
            <p className="font-medium">{t('ai.clients.cursor.title')}</p>
            <p className="text-sm text-slate-600">{t('ai.clients.cursor.steps')}</p>
            <pre className="overflow-x-auto rounded bg-slate-100 p-2 text-xs">{cursorConfig}</pre>
          </Card>
        </div>
      </div>
    </Section>
  );
}

function permissionLabel(t: (key: string) => string, permission: Permission): string {
  const [resource, level] = permission.split('.') as [string, string];
  return `${t(`permissions.resources.${resource}`)} (${t(`permissions.${level}`)})`;
}

function ConnectionsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('ai-connections');
  const connections = useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: AiConnection[] }>('GET', '/v1/ai/connections'),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/ai/connections/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const rows = connections.data?.data ?? [];
  return (
    <Section title={t('ai.connectionsTitle')}>
      <ErrorAlert error={connections.error ?? revoke.error} />
      <Table
        head={[
          t('ai.connection.client'),
          t('ai.connection.permissions'),
          t('ai.connection.created'),
          t('ai.connection.lastUsed'),
          '',
        ]}
        empty={rows.length === 0 ? <Empty>{t('ai.connectionsEmpty')}</Empty> : undefined}
      >
        {rows.map((row) => (
          <tr key={row.id}>
            <Cell className="font-medium">{row.client_name}</Cell>
            <Cell className="text-xs">{row.permissions.map((p) => permissionLabel(t, p)).join(', ')}</Cell>
            <Cell>{formatDateTime(row.created_at)}</Cell>
            <Cell>{row.last_used_at ? formatDateTime(row.last_used_at) : t('ai.connection.never')}</Cell>
            <Cell>
              <ConfirmButton
                label={t('ai.connection.revoke')}
                onConfirm={() => {
                  revoke.mutate(row.id);
                }}
                busy={revoke.isPending}
              />
            </Cell>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

function SettingsSection({ settings }: { settings: AiSettings }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const settingsKey = useWorkspaceKey('ai-settings');
  const modelsKey = useWorkspaceKey('ai-models', settings.provider, settings.key_hint, settings.base_url);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [provider, setProvider] = useState<AiProviderId | ''>(settings.provider ?? '');
  const [model, setModel] = useState(settings.model ?? '');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(settings.base_url ?? '');
  const writable = can('settings.write');

  useEffect(() => {
    setEnabled(settings.enabled);
    setProvider(settings.provider ?? '');
    setModel(settings.model ?? '');
    setBaseUrl(settings.base_url ?? '');
  }, [settings]);

  const configured = Boolean(settings.provider && (settings.has_key || settings.provider === 'openai_compatible'));
  const models = useQuery({
    queryKey: modelsKey,
    queryFn: () => api.request<AiModels>('GET', '/v1/ai/models'),
    enabled: configured && settings.enabled,
    staleTime: 5 * 60_000,
  });
  const save = useMutation({
    mutationFn: () =>
      api.request<AiSettings>('PUT', '/v1/ai/settings', {
        enabled,
        provider: provider === '' ? null : provider,
        model: model === '' ? null : model,
        ...(apiKey ? { api_key: apiKey } : {}),
        ...(provider === 'openai_compatible' ? { base_url: baseUrl || null } : {}),
      }),
    onSuccess: async (data) => {
      setApiKey('');
      queryClient.setQueryData(settingsKey, data);
      await queryClient.invalidateQueries({ queryKey: ['ws'] });
    },
  });
  const removeKey = useMutation({
    mutationFn: () => api.request('DELETE', '/v1/ai/settings/api-key'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsKey }),
  });

  const suggested = settings.providers.find((item) => item.id === provider)?.suggested_model ?? null;
  const sameProvider = provider === settings.provider;
  const available = sameProvider ? (models.data?.models ?? []) : [];

  return (
    <Section title={t('ai.settingsTitle')}>
      <form
        className="flex max-w-xl flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <p className="text-sm text-slate-600">{t('ai.settingsIntro')}</p>
        <Checkbox label={t('ai.enabled')} checked={enabled} onChange={setEnabled} />
        <SelectField
          label={t('ai.provider')}
          value={provider}
          disabled={!writable}
          onChange={(event) => {
            setProvider(event.target.value as AiProviderId | '');
            setModel('');
          }}
        >
          <option value="">{t('ai.providerNone')}</option>
          {settings.providers
            .filter((item) => item.enabled || item.id === settings.provider)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {t(`ai.providers.${item.id}`)}
              </option>
            ))}
        </SelectField>
        {provider === 'openai_compatible' && (
          <TextField
            label={t('ai.baseUrl')}
            hint={t('ai.baseUrlHint')}
            type="url"
            value={baseUrl}
            disabled={!writable}
            onChange={(event) => {
              setBaseUrl(event.target.value);
            }}
          />
        )}
        <TextField
          label={t('ai.apiKey')}
          hint={
            sameProvider && settings.key_hint ? t('ai.apiKeyHint', { hint: settings.key_hint }) : t('ai.apiKeyEmpty')
          }
          type="password"
          autoComplete="off"
          value={apiKey}
          disabled={!writable}
          onChange={(event) => {
            setApiKey(event.target.value);
          }}
        />
        {available.length > 0 ? (
          <SelectField
            label={t('ai.model')}
            hint={suggested ? t('ai.modelSuggested', { model: suggested }) : undefined}
            value={model}
            disabled={!writable}
            onChange={(event) => {
              setModel(event.target.value);
            }}
          >
            <option value="">{suggested ? `${t('ai.modelAuto')} (${suggested})` : t('ai.providerNone')}</option>
            {available.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name === item.id ? item.id : `${item.name} (${item.id})`}
              </option>
            ))}
          </SelectField>
        ) : (
          <TextField
            label={t('ai.model')}
            hint={[suggested ? t('ai.modelSuggested', { model: suggested }) : null, t('ai.modelLoadHint')]
              .filter(Boolean)
              .join(' ')}
            value={model}
            disabled={!writable}
            onChange={(event) => {
              setModel(event.target.value);
            }}
          />
        )}
        {models.error && (
          <Alert tone="warning">
            {t('ai.modelsError', { error: problemMessage(models.error, t('common.unexpectedError')) })}
          </Alert>
        )}
        <ErrorAlert error={save.error ?? removeKey.error} />
        {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
        {writable && (
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              {t('ai.save')}
            </Button>
            {settings.has_key && (
              <ConfirmButton
                label={t('ai.removeKey')}
                onConfirm={() => {
                  removeKey.mutate();
                }}
                busy={removeKey.isPending}
              />
            )}
          </div>
        )}
      </form>
    </Section>
  );
}

export function AiPage() {
  const { t } = useTranslation();
  const key = useWorkspaceKey('ai-settings');
  const settings = useQuery({ queryKey: key, queryFn: () => api.request<AiSettings>('GET', '/v1/ai/settings') });
  if (settings.error) return <ErrorAlert error={settings.error} />;
  if (!settings.data) return <p>{t('common.loading')}</p>;
  const data = settings.data;
  return (
    <>
      <PageHeader title={t('ai.title')} intro={t('ai.intro')} />
      <div className="flex flex-col gap-4">
        {!data.plan_enabled && <Alert tone="warning">{t('ai.planDisabled')}</Alert>}
        {data.plan_enabled && !data.enabled && <Alert tone="warning">{t('ai.workspaceDisabled')}</Alert>}
        <ConnectSection settings={data} />
        <ConnectionsSection />
        <SettingsSection settings={data} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Consentimento OAuth (fora do layout: a pessoa chega aqui vinda da IA)

export function OAuthConsentPage() {
  const { t } = useTranslation();
  const query = window.location.search;
  const params = Object.fromEntries(new URLSearchParams(query));
  const session = useQuery(sessionQuery);
  const info = useQuery({
    queryKey: ['oauth-consent', query],
    queryFn: () => api.request<ConsentInfo>('GET', `/console-api/oauth/authorization${query}`),
    enabled: session.data?.stage === 'active',
  });
  const [workspaceId, setWorkspaceId] = useState('');
  const [permissions, setPermissions] = useState<Permission[]>([]);

  useEffect(() => {
    if (session.data && session.data.stage !== 'active') {
      rememberReturnTo(`/oauth/consent${query}`);
      window.location.assign('/login');
    }
    if (session.error) {
      rememberReturnTo(`/oauth/consent${query}`);
      window.location.assign('/login');
    }
  }, [session.data, session.error, query]);

  const workspace = info.data?.workspaces.find((w) => w.id === workspaceId) ?? info.data?.workspaces[0] ?? null;
  useEffect(() => {
    if (!info.data || !workspace) return;
    setWorkspaceId(workspace.id);
    const requested = info.data.requested_permissions;
    const base = requested.length > 0 ? requested : workspace.permissions.filter((p) => p.endsWith('.read'));
    setPermissions(base.filter((p) => workspace.permissions.includes(p)));
    // Só na primeira carga e ao trocar de workspace.
  }, [info.data, workspace?.id]);

  const decide = useMutation({
    mutationFn: (approve: boolean) =>
      approve
        ? api.request<{ redirect_to: string }>('POST', '/console-api/oauth/authorization', {
            ...params,
            workspace_id: workspaceId,
            permissions,
          })
        : api.request<{ redirect_to: string }>('POST', '/console-api/oauth/denial', params),
    onSuccess: (data) => {
      window.location.assign(data.redirect_to);
    },
  });

  if (session.isLoading || (session.data?.stage === 'active' && info.isLoading)) {
    return <AuthShell>{t('common.loading')}</AuthShell>;
  }
  if (info.error || !info.data || !workspace) {
    return (
      <AuthShell>
        <Card className="flex flex-col gap-3">
          <Alert tone="error">
            {info.error ? problemMessage(info.error, t('consent.invalid')) : t('consent.invalid')}
          </Alert>
        </Card>
      </AuthShell>
    );
  }
  const client = info.data.client;
  return (
    <AuthShell>
      <Card className="flex flex-col gap-4" data-testid="oauth-consent">
        <h1 className="text-xl font-semibold">{t('consent.title', { client: client.name })}</h1>
        <p className="text-sm text-slate-600">
          {t('consent.intro', { client: client.name, host: client.redirect_host })}
        </p>
        <SelectField
          label={t('consent.workspace')}
          value={workspace.id}
          onChange={(event) => {
            setWorkspaceId(event.target.value);
          }}
        >
          {info.data.workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </SelectField>
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{t('consent.permissions')}</p>
          <PermissionMatrix
            value={permissions}
            onChange={setPermissions}
            allowed={(permission) => workspace.permissions.includes(permission)}
          />
          <p className="text-xs text-slate-500">{t('consent.permissionsHint')}</p>
        </div>
        <ErrorAlert error={decide.error} />
        <div className="flex gap-2">
          <Button
            disabled={permissions.length === 0 || decide.isPending}
            onClick={() => {
              decide.mutate(true);
            }}
          >
            {t('consent.approve')}
          </Button>
          <Button
            variant="secondary"
            disabled={decide.isPending}
            onClick={() => {
              decide.mutate(false);
            }}
          >
            {t('consent.deny')}
          </Button>
        </div>
        {permissions.length === 0 && <p className="text-xs text-slate-500">{t('consent.none')}</p>}
      </Card>
    </AuthShell>
  );
}
