import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, sessionQuery } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import type { Sender } from '../sending-api.ts';
import { useDomains } from './domains.tsx';

export function useSenders() {
  const key = useWorkspaceKey('senders');
  return useQuery({ queryKey: key, queryFn: () => api.request<{ data: Sender[] }>('GET', '/v1/senders') });
}

function TrackingSettings() {
  const { t } = useTranslation();
  const { workspace } = useConsole();
  const queryClient = useQueryClient();
  const [domain, setDomain] = useState(workspace?.tracking_domain ?? '');
  const update = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api.request('PATCH', `/console-api/workspaces/${workspace?.id ?? ''}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey }),
  });
  if (!workspace) return null;
  return (
    <Section title={t('senders.tracking')}>
      <div className="flex flex-col gap-3">
        <Checkbox
          label={t('senders.trackOpens')}
          checked={workspace.track_opens}
          onChange={(checked) => {
            update.mutate({ track_opens: checked });
          }}
        />
        <Checkbox
          label={t('senders.trackClicks')}
          checked={workspace.track_clicks}
          onChange={(checked) => {
            update.mutate({ track_clicks: checked });
          }}
        />
        <Checkbox
          label={t('senders.trackWithoutConsent')}
          hint={t('senders.trackWithoutConsentHint')}
          checked={workspace.track_without_consent}
          onChange={(checked) => {
            update.mutate({ track_without_consent: checked });
          }}
        />
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate({ tracking_domain: domain.trim() });
          }}
        >
          <TextField
            label={t('senders.trackingDomain')}
            hint={t('senders.trackingDomainHint')}
            placeholder="links.suaempresa.com.br"
            value={domain}
            onChange={(event) => {
              setDomain(event.target.value);
            }}
          />
          <Button type="submit" variant="secondary" disabled={update.isPending}>
            {t('common.save')}
          </Button>
        </form>
        <ErrorAlert error={update.error} />
      </div>
    </Section>
  );
}

export function SendersPage() {
  const { t } = useTranslation();
  const { can, isOwner } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('senders');
  const senders = useSenders();
  const domains = useDomains();
  const verified = (domains.data?.data ?? []).filter((d) => d.status === 'verified');
  const [form, setForm] = useState({ local: '', domain: '', name: '', reply_to: '', is_default: false });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const selectedDomain = (form.domain === '' ? verified[0]?.domain : form.domain) ?? '';
  const create = useMutation({
    mutationFn: () =>
      api.request('POST', '/v1/senders', {
        email: `${form.local.trim()}@${selectedDomain}`,
        name: form.name,
        reply_to: form.reply_to.trim() || null,
        is_default: form.is_default,
      }),
    onSuccess: async () => {
      setForm({ local: '', domain: '', name: '', reply_to: '', is_default: false });
      await refresh();
    },
  });
  const makeDefault = useMutation({
    mutationFn: (id: string) => api.request('PATCH', `/v1/senders/${id}`, { is_default: true }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/senders/${id}`),
    onSuccess: refresh,
  });
  const canWrite = can('settings.write');
  const rows = senders.data?.data ?? [];
  return (
    <>
      <PageHeader title={t('senders.title')} intro={t('senders.intro')} />
      <div className="flex flex-col gap-4">
        {canWrite && (
          <Section title={t('senders.new')}>
            {domains.isSuccess && verified.length === 0 ? (
              <p className="text-sm text-slate-600">{t('senders.noDomain')}</p>
            ) : (
              <form
                className="grid gap-3 md:grid-cols-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  create.mutate();
                }}
              >
                <div className="flex items-end gap-1">
                  <TextField
                    label={t('senders.email')}
                    required
                    placeholder="contato"
                    value={form.local}
                    onChange={(event) => {
                      setForm({ ...form, local: event.target.value.replace(/@.*$/, '') });
                    }}
                  />
                  <span className="pb-2">@</span>
                  <SelectField
                    label=" "
                    value={selectedDomain}
                    onChange={(event) => {
                      setForm({ ...form, domain: event.target.value });
                    }}
                  >
                    {verified.map((d) => (
                      <option key={d.id} value={d.domain}>
                        {d.domain}
                      </option>
                    ))}
                  </SelectField>
                </div>
                <TextField
                  label={t('senders.name')}
                  required
                  value={form.name}
                  onChange={(event) => {
                    setForm({ ...form, name: event.target.value });
                  }}
                />
                <TextField
                  label={t('senders.replyTo')}
                  hint={t('senders.replyToHint')}
                  type="email"
                  value={form.reply_to}
                  onChange={(event) => {
                    setForm({ ...form, reply_to: event.target.value });
                  }}
                />
                <div className="flex items-center">
                  <Checkbox
                    label={t('senders.isDefault')}
                    checked={form.is_default}
                    onChange={(checked) => {
                      setForm({ ...form, is_default: checked });
                    }}
                  />
                </div>
                <div className="md:col-span-2">
                  <ErrorAlert error={create.error} />
                </div>
                <div>
                  <Button type="submit" disabled={create.isPending}>
                    {t('common.create')}
                  </Button>
                </div>
              </form>
            )}
          </Section>
        )}
        <Section>
          <ErrorAlert error={senders.error ?? remove.error ?? makeDefault.error} />
          <Table
            head={[t('senders.email'), t('senders.name'), t('senders.replyTo'), '']}
            empty={senders.isSuccess && rows.length === 0 && <Empty>{t('senders.empty')}</Empty>}
          >
            {rows.map((sender) => (
              <tr key={sender.id}>
                <Cell className="font-medium">
                  {sender.email} {sender.is_default && <Badge tone="success">{t('senders.default')}</Badge>}
                </Cell>
                <Cell>{sender.name}</Cell>
                <Cell>{sender.reply_to ?? '—'}</Cell>
                <Cell>
                  {canWrite && (
                    <span className="flex flex-wrap gap-2">
                      {!sender.is_default && (
                        <Button
                          variant="secondary"
                          onClick={() => {
                            makeDefault.mutate(sender.id);
                          }}
                        >
                          {t('senders.makeDefault')}
                        </Button>
                      )}
                      <ConfirmButton
                        label={t('common.delete')}
                        busy={remove.isPending}
                        onConfirm={() => {
                          remove.mutate(sender.id);
                        }}
                      />
                    </span>
                  )}
                </Cell>
              </tr>
            ))}
          </Table>
        </Section>
        {isOwner && <TrackingSettings />}
      </div>
    </>
  );
}
