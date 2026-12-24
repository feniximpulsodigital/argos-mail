import { Alert, Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, RESOURCES, type ApiKey, type Permission } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';

/** Matriz recurso × (leitura, escrita); escrita marca a leitura junto. */
export function PermissionMatrix({
  value,
  onChange,
  allowed,
}: {
  value: Permission[];
  onChange: (value: Permission[]) => void;
  /** Só oferece o que quem está editando pode conceder (o servidor confere de novo). */
  allowed?: (permission: Permission) => boolean;
}) {
  const { t } = useTranslation();
  const toggle = (permission: Permission, checked: boolean) => {
    const set = new Set(value);
    const [resource, level] = permission.split('.') as [string, 'read' | 'write'];
    if (checked) {
      set.add(permission);
      if (level === 'write') set.add(`${resource}.read` as Permission);
    } else {
      set.delete(permission);
      if (level === 'read') set.delete(`${resource}.write` as Permission);
    }
    onChange([...set].sort());
  };
  return (
    <table className="text-sm">
      <thead>
        <tr className="text-xs text-slate-500">
          <th className="pr-6 text-left font-medium">{t('permissions.resource')}</th>
          <th className="px-3 font-medium">{t('permissions.read')}</th>
          <th className="px-3 font-medium">{t('permissions.write')}</th>
        </tr>
      </thead>
      <tbody>
        {RESOURCES.map((resource) => (
          <tr key={resource}>
            <td className="pr-6">{t(`permissions.resources.${resource}`)}</td>
            {(['read', 'write'] as const).map((level) => {
              const permission: Permission = `${resource}.${level}`;
              return (
                <td key={level} className="px-3 text-center">
                  <input
                    type="checkbox"
                    aria-label={`${t(`permissions.resources.${resource}`)} — ${t(`permissions.${level}`)}`}
                    disabled={allowed ? !allowed(permission) : false}
                    checked={value.includes(permission)}
                    onChange={(event) => {
                      toggle(permission, event.target.checked);
                    }}
                  />
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ApiKeysPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('api-keys');
  const keys = useQuery({ queryKey: key, queryFn: () => api.request<{ data: ApiKey[] }>('GET', '/v1/api-keys') });
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<Permission[]>(['contacts.read', 'contacts.write']);
  const [copied, setCopied] = useState(false);
  const create = useMutation({
    mutationFn: () => api.request<ApiKey & { secret: string }>('POST', '/v1/api-keys', { name, permissions }),
    onSuccess: async () => {
      setName('');
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/api-keys/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const rows = keys.data?.data ?? [];
  return (
    <>
      <PageHeader title={t('apiKeys.title')} intro={t('apiKeys.intro')} />
      <div className="flex flex-col gap-4">
        {create.data && (
          <Alert tone="success">
            <p className="font-medium">{t('apiKeys.createdTitle')}</p>
            <p className="text-sm">{t('apiKeys.createdIntro')}</p>
            <code className="mt-2 block break-all rounded bg-white p-2 text-sm">{create.data.secret}</code>
            <Button
              className="mt-2"
              variant="secondary"
              onClick={() => {
                void navigator.clipboard.writeText(create.data.secret).then(() => {
                  setCopied(true);
                });
              }}
            >
              {copied ? t('apiKeys.copied') : t('apiKeys.copy')}
            </Button>
          </Alert>
        )}
        <Section title={t('apiKeys.new')}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <TextField
              label={t('apiKeys.name')}
              hint={t('apiKeys.nameHint')}
              required
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
            <PermissionMatrix value={permissions} onChange={setPermissions} allowed={can} />
            <ErrorAlert error={create.error} />
            <div>
              <Button type="submit" disabled={create.isPending || permissions.length === 0}>
                {t('apiKeys.create')}
              </Button>
            </div>
          </form>
        </Section>
        <Section title={t('apiKeys.list')}>
          <ErrorAlert error={keys.error ?? revoke.error} />
          <Table
            head={[t('apiKeys.name'), t('apiKeys.prefix'), t('apiKeys.permissions'), t('apiKeys.lastUsed'), '']}
            empty={keys.isSuccess && rows.length === 0 && <Empty>{t('apiKeys.empty')}</Empty>}
          >
            {rows.map((row) => (
              <tr key={row.id}>
                <Cell className="font-medium">
                  {row.name}
                  {row.revoked_at && (
                    <span className="ml-2">
                      <Badge tone="error">{t('apiKeys.revoked')}</Badge>
                    </span>
                  )}
                </Cell>
                <Cell>
                  <code className="text-xs">am_{row.prefix}_…</code>
                </Cell>
                <Cell className="max-w-xs text-xs text-slate-600">{row.permissions.join(', ')}</Cell>
                <Cell className="text-xs">{formatDateTime(row.last_used_at)}</Cell>
                <Cell>
                  {!row.revoked_at && (
                    <ConfirmButton
                      label={t('apiKeys.revoke')}
                      busy={revoke.isPending}
                      onConfirm={() => {
                        revoke.mutate(row.id);
                      }}
                    />
                  )}
                </Cell>
              </tr>
            ))}
          </Table>
        </Section>
      </div>
    </>
  );
}
