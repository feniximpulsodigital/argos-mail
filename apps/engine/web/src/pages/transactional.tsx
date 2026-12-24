import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import type { TransactionalNotification } from '../sending-api.ts';
import { useSenders } from './senders.tsx';
import { useTemplates } from './templates.tsx';

function sendSnippet(key: string): string {
  const body = {
    notification: key,
    contact: { email: 'cliente@exemplo.com.br', first_name: 'Maria' },
    data: { pedido: '1234' },
    external_id: 'pedido-1234-confirmacao',
  };
  return [
    `curl -X POST ${window.location.origin}/v1/transactional/send \\`,
    `  -H "Authorization: Bearer $ARGOS_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${JSON.stringify(body)}'`,
  ].join('\n');
}

function NewNotification({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const templates = useTemplates();
  const senders = useSenders();
  const queryClient = useQueryClient();
  const prefix = useWorkspaceKey('transactional');
  const templateList = (templates.data?.data ?? []).filter((item) => item.category !== 'marketing');
  const senderList = senders.data?.data ?? [];
  const [form, setForm] = useState({ key: '', name: '', template_id: '', sender_id: '' });
  const [track, setTrack] = useState({ track_opens: true, track_clicks: true });
  const create = useMutation({
    mutationFn: () =>
      api.request('POST', '/v1/transactional-notifications', {
        ...form,
        template_id: form.template_id === '' ? templateList[0]?.id : form.template_id,
        sender_id: form.sender_id === '' ? (senderList.find((s) => s.is_default) ?? senderList[0])?.id : form.sender_id,
        ...track,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: prefix });
      onDone();
    },
  });
  if (templateList.length === 0 || senderList.length === 0)
    return (
      <Section>
        <p className="text-sm text-slate-600">{t('transactional.needs')}</p>
      </Section>
    );
  return (
    <Section title={t('transactional.new')}>
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <TextField
          label={t('transactional.key')}
          hint={t('transactional.keyHint')}
          required
          pattern="[a-z0-9][a-z0-9_\-]*"
          placeholder="pedido-confirmado"
          value={form.key}
          onChange={(event) => {
            setForm({ ...form, key: event.target.value });
          }}
        />
        <TextField
          label={t('transactional.name')}
          required
          value={form.name}
          onChange={(event) => {
            setForm({ ...form, name: event.target.value });
          }}
        />
        <SelectField
          label={t('transactional.template')}
          value={form.template_id}
          onChange={(event) => {
            setForm({ ...form, template_id: event.target.value });
          }}
        >
          {templateList.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label={t('transactional.sender')}
          value={form.sender_id}
          onChange={(event) => {
            setForm({ ...form, sender_id: event.target.value });
          }}
        >
          {senderList.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} &lt;{item.email}&gt;
            </option>
          ))}
        </SelectField>
        <Checkbox
          label={t('transactional.trackOpens')}
          checked={track.track_opens}
          onChange={(checked) => {
            setTrack({ ...track, track_opens: checked });
          }}
        />
        <Checkbox
          label={t('transactional.trackClicks')}
          checked={track.track_clicks}
          onChange={(checked) => {
            setTrack({ ...track, track_clicks: checked });
          }}
        />
        <div className="md:col-span-2">
          <Button type="submit" disabled={create.isPending}>
            {t('common.create')}
          </Button>
          <ErrorAlert error={create.error} />
        </div>
      </form>
    </Section>
  );
}

export function TransactionalPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('transactional');
  const [creating, setCreating] = useState(false);
  const notifications = useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: TransactionalNotification[] }>('GET', '/v1/transactional-notifications'),
  });
  const templates = useTemplates();
  const senders = useSenders();
  const remove = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/transactional-notifications/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const rows = notifications.data?.data ?? [];
  const templateName = (id: string) => templates.data?.data.find((item) => item.id === id)?.name ?? '—';
  const senderEmail = (id: string) => senders.data?.data.find((item) => item.id === id)?.email ?? '—';
  const canWrite = can('transactional.write');
  return (
    <>
      <PageHeader
        title={t('transactional.title')}
        intro={t('transactional.intro')}
        actions={
          canWrite && (
            <Button
              onClick={() => {
                setCreating(!creating);
              }}
            >
              {creating ? t('common.cancel') : t('transactional.new')}
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-4">
        {creating && (
          <NewNotification
            onDone={() => {
              setCreating(false);
            }}
          />
        )}
        <Section>
          <ErrorAlert error={notifications.error ?? remove.error} />
          <Table
            head={[
              t('transactional.key'),
              t('transactional.name'),
              t('transactional.template'),
              t('transactional.sender'),
              '',
            ]}
            empty={rows.length === 0 ? <Empty>{t('transactional.empty')}</Empty> : undefined}
          >
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-slate-100">
                <Cell>
                  <code className="rounded bg-slate-100 px-1">{row.key}</code>
                </Cell>
                <Cell>
                  {row.name}{' '}
                  {!row.track_opens && !row.track_clicks && (
                    <Badge tone="neutral">{t('transactional.noTracking')}</Badge>
                  )}
                </Cell>
                <Cell>{templateName(row.template_id)}</Cell>
                <Cell>{senderEmail(row.sender_id)}</Cell>
                <Cell>
                  {canWrite && (
                    <ConfirmButton
                      label={t('common.delete')}
                      busy={remove.isPending}
                      onConfirm={() => {
                        remove.mutate(row.id);
                      }}
                    />
                  )}
                </Cell>
              </tr>
            ))}
          </Table>
        </Section>
        <Section title={t('transactional.howToSend')}>
          <p className="mb-2 text-sm text-slate-600">{t('transactional.howToSendHint')}</p>
          <pre className="overflow-x-auto rounded-md bg-slate-900 p-3 text-xs text-slate-100">
            {sendSnippet(rows[0]?.key ?? 'pedido-confirmado')}
          </pre>
        </Section>
      </div>
    </>
  );
}
