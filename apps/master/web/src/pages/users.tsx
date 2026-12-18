import { Badge, Button, Card, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Role, type UserRow } from '../api.ts';
import { ErrorAlert, PageHeader } from '../components.tsx';

export function UsersPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', role: 'suporte' as Role, password: '' });
  const query = useQuery({ queryKey: ['users'], queryFn: () => api.request<{ data: UserRow[] }>('GET', '/api/users') });
  const create = useMutation({
    mutationFn: () => api.request('POST', '/api/users', form),
    onSuccess: async () => {
      setCreating(false);
      setForm({ name: '', email: '', role: 'suporte', password: '' });
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    },
  });
  const disable = useMutation({
    mutationFn: (id: string) => api.request('POST', `/api/users/${id}/disable`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  });

  function submit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <>
      <PageHeader
        title={t('users.title')}
        actions={
          <Button
            onClick={() => {
              setCreating(true);
            }}
          >
            {t('users.new')}
          </Button>
        }
      />
      {creating && (
        <Card className="mb-6">
          <form className="grid gap-4 md:grid-cols-2" onSubmit={submit}>
            <TextField
              label={t('users.name')}
              required
              value={form.name}
              onChange={(event) => {
                setForm({ ...form, name: event.target.value });
              }}
            />
            <TextField
              label={t('users.email')}
              type="email"
              required
              value={form.email}
              onChange={(event) => {
                setForm({ ...form, email: event.target.value });
              }}
            />
            <SelectField
              label={t('users.role')}
              value={form.role}
              onChange={(event) => {
                setForm({ ...form, role: event.target.value as Role });
              }}
            >
              {(['owner', 'financeiro', 'suporte'] as const).map((role) => (
                <option key={role} value={role}>
                  {t(`roles.${role}`)}
                </option>
              ))}
            </SelectField>
            <TextField
              label={t('users.password')}
              hint={t('users.passwordHint')}
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              value={form.password}
              onChange={(event) => {
                setForm({ ...form, password: event.target.value });
              }}
            />
            <div className="md:col-span-2">
              <ErrorAlert error={create.error} />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={create.isPending}>
                {t('common.create')}
              </Button>
              <Button
                onClick={() => {
                  setCreating(false);
                }}
              >
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        </Card>
      )}
      <ErrorAlert error={query.error ?? disable.error} />
      <table className="w-full rounded-lg border bg-white text-left text-sm">
        <thead className="bg-slate-50 text-slate-600">
          <tr>
            <th className="p-3">{t('users.name')}</th>
            <th className="p-3">{t('users.email')}</th>
            <th className="p-3">{t('users.role')}</th>
            <th className="p-3">{t('users.twoFactor')}</th>
            <th className="p-3" />
          </tr>
        </thead>
        <tbody>
          {query.data?.data.map((user) => (
            <tr key={user.id} className="border-t">
              <td className="p-3">{user.name}</td>
              <td className="p-3">{user.email}</td>
              <td className="p-3">{t(`roles.${user.role}`)}</td>
              <td className="p-3">
                {user.disabled ? (
                  <Badge>{t('users.disabled')}</Badge>
                ) : (
                  <Badge tone={user.totp_enabled ? 'success' : 'warning'}>
                    {user.totp_enabled ? t('users.enabled') : t('users.pending')}
                  </Badge>
                )}
              </td>
              <td className="p-3 text-right">
                {!user.disabled && (
                  <Button
                    variant="danger"
                    disabled={disable.isPending}
                    onClick={() => {
                      disable.mutate(user.id);
                    }}
                  >
                    {t('users.disable')}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
