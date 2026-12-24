import { Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Member, type Permission } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole } from '../console-context.tsx';
import { PermissionMatrix } from './api-keys.tsx';

type Memberships = Record<string, Permission[]>;

const DEFAULT_PERMISSIONS: Permission[] = ['contacts.read', 'lists.read'];

/** Escolha dos workspaces do membro e das permissões em cada um. */
function MembershipEditor({ value, onChange }: { value: Memberships; onChange: (value: Memberships) => void }) {
  const { session } = useConsole();
  return (
    <div className="flex flex-col gap-4">
      {session.workspaces.map((w) => {
        const permissions = value[w.id];
        return (
          <div key={w.id} className="rounded-md border border-slate-200 p-3">
            <Checkbox
              label={<span className="font-medium">{w.name}</span>}
              checked={permissions !== undefined}
              onChange={(checked) => {
                const rest = Object.fromEntries(Object.entries(value).filter(([id]) => id !== w.id));
                onChange(checked ? { ...rest, [w.id]: DEFAULT_PERMISSIONS } : rest);
              }}
            />
            {permissions !== undefined && (
              <div className="mt-2 pl-6">
                <PermissionMatrix
                  value={permissions}
                  onChange={(list) => {
                    onChange({ ...value, [w.id]: list });
                  }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const toBody = (value: Memberships) =>
  Object.entries(value).map(([workspace_id, permissions]) => ({ workspace_id, permissions }));

function MemberRow({ member, onChanged }: { member: Member; onChanged: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const { session } = useConsole();
  const [editing, setEditing] = useState(false);
  const [memberships, setMemberships] = useState<Memberships>(() =>
    Object.fromEntries(member.workspaces.map((w) => [w.workspace_id, w.permissions])),
  );
  const save = useMutation({
    mutationFn: () => api.request('PATCH', `/console-api/members/${member.id}`, { workspaces: toBody(memberships) }),
    onSuccess: async () => {
      setEditing(false);
      await onChanged();
    },
  });
  const disable = useMutation({
    mutationFn: () => api.request('DELETE', `/console-api/members/${member.id}`),
    onSuccess: onChanged,
  });
  const names = member.workspaces
    .map((w) => session.workspaces.find((s) => s.id === w.workspace_id)?.name)
    .filter(Boolean)
    .join(', ');
  return (
    <>
      <tr>
        <Cell>
          <span className="font-medium">{member.name}</span>
          <span className="block text-xs text-slate-500">{member.email}</span>
        </Cell>
        <Cell>
          <span className="flex flex-wrap gap-1">
            {member.role === 'owner' && <Badge tone="info">{t('members.owner')}</Badge>}
            {member.disabled ? (
              <Badge tone="error">{t('members.disabled')}</Badge>
            ) : member.activated ? (
              <Badge tone="success">{t('members.active')}</Badge>
            ) : (
              <Badge tone="warning">{t('members.invited')}</Badge>
            )}
            {member.totp_enabled && <Badge>{t('members.totp')}</Badge>}
          </span>
        </Cell>
        <Cell className="text-xs">{member.role === 'owner' ? t('members.allWorkspaces') : names || '—'}</Cell>
        <Cell>
          {member.role !== 'owner' && !member.disabled && (
            <span className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  setEditing(!editing);
                }}
              >
                {editing ? t('common.cancel') : t('members.editAccess')}
              </Button>
              <ConfirmButton
                label={t('members.disable')}
                busy={disable.isPending}
                onConfirm={() => {
                  disable.mutate();
                }}
              />
            </span>
          )}
        </Cell>
      </tr>
      {editing && (
        <tr>
          <td colSpan={4} className="bg-slate-50 p-4">
            <MembershipEditor value={memberships} onChange={setMemberships} />
            <ErrorAlert error={save.error} />
            <Button
              className="mt-3"
              disabled={save.isPending}
              onClick={() => {
                save.mutate();
              }}
            >
              {t('common.save')}
            </Button>
          </td>
        </tr>
      )}
      {disable.error !== null && (
        <tr>
          <td colSpan={4}>
            <ErrorAlert error={disable.error} />
          </td>
        </tr>
      )}
    </>
  );
}

export function MembersPage() {
  const { t } = useTranslation();
  const { workspace } = useConsole();
  const queryClient = useQueryClient();
  const members = useQuery({
    queryKey: ['members'],
    queryFn: () => api.request<{ data: Member[] }>('GET', '/console-api/members'),
  });
  const [inviting, setInviting] = useState(false);
  const [form, setForm] = useState({ name: '', email: '' });
  const [memberships, setMemberships] = useState<Memberships>(() =>
    workspace ? { [workspace.id]: DEFAULT_PERMISSIONS } : {},
  );
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['members'] });
  const invite = useMutation({
    mutationFn: () => api.request('POST', '/console-api/members', { ...form, workspaces: toBody(memberships) }),
    onSuccess: async () => {
      setInviting(false);
      setForm({ name: '', email: '' });
      await refresh();
    },
  });
  const rows = members.data?.data ?? [];
  return (
    <>
      <PageHeader
        title={t('members.title')}
        intro={t('members.intro')}
        actions={
          <Button
            onClick={() => {
              setInviting(!inviting);
            }}
          >
            {inviting ? t('common.cancel') : t('members.invite')}
          </Button>
        }
      />
      <div className="flex flex-col gap-4">
        {inviting && (
          <Section title={t('members.invite')}>
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                invite.mutate();
              }}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <TextField
                  label={t('members.name')}
                  required
                  value={form.name}
                  onChange={(event) => {
                    setForm({ ...form, name: event.target.value });
                  }}
                />
                <TextField
                  label={t('members.email')}
                  type="email"
                  required
                  value={form.email}
                  onChange={(event) => {
                    setForm({ ...form, email: event.target.value });
                  }}
                />
              </div>
              <MembershipEditor value={memberships} onChange={setMemberships} />
              <ErrorAlert error={invite.error} />
              <div>
                <Button type="submit" disabled={invite.isPending || Object.keys(memberships).length === 0}>
                  {t('members.sendInvite')}
                </Button>
              </div>
            </form>
          </Section>
        )}
        <Section>
          <ErrorAlert error={members.error} />
          <Table
            head={[t('members.person'), t('members.state'), t('members.workspaces'), '']}
            empty={members.isSuccess && rows.length === 0 && <Empty>{t('members.empty')}</Empty>}
          >
            {rows.map((member) => (
              <MemberRow key={member.id} member={member} onChanged={refresh} />
            ))}
          </Table>
        </Section>
      </div>
    </>
  );
}
