import { Badge, Button, Card, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Server } from '../api.ts';
import { ErrorAlert, PageHeader, parseOptionalInt } from '../components.tsx';
import { formatDateTime } from '../format.ts';

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(0)}%`;
}

function NewServerForm({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: '',
    api_url: '',
    api_token: '',
    backup: '',
    ip: '',
    mem: '80',
    disk: '80',
    silos: '',
  });
  const create = useMutation({
    mutationFn: () =>
      api.request('POST', '/api/servers', {
        kind: 'easypanel',
        name: form.name,
        api_url: form.api_url,
        api_token: form.api_token,
        ...(form.backup ? { backup_storage_provider_id: form.backup } : {}),
        ...(form.ip ? { public_ipv4: form.ip.trim() } : {}),
        max_memory_pct: Number(form.mem),
        max_disk_pct: Number(form.disk),
        max_silos: parseOptionalInt(form.silos),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['servers'] });
      onDone();
    },
  });
  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => {
      setForm({ ...form, [key]: event.target.value });
    },
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }
  return (
    <Card className="mb-6">
      <form className="grid gap-4 md:grid-cols-2" onSubmit={submit}>
        <TextField label={t('servers.name')} required {...field('name')} />
        <TextField
          label={t('servers.apiUrl')}
          type="url"
          required
          placeholder="https://painel.exemplo.com/api"
          {...field('api_url')}
        />
        <TextField label={t('servers.apiToken')} type="password" required autoComplete="off" {...field('api_token')} />
        <TextField label={t('servers.backupProvider')} {...field('backup')} />
        <TextField label={t('servers.publicIp')} hint={t('servers.publicIpHint')} {...field('ip')} />
        <TextField label={t('servers.maxMemory')} type="number" min={10} max={100} {...field('mem')} />
        <TextField label={t('servers.maxDisk')} type="number" min={10} max={100} {...field('disk')} />
        <TextField
          label={t('servers.maxSilos')}
          hint={t('servers.maxSilosHint')}
          type="number"
          min={0}
          {...field('silos')}
        />
        <div className="md:col-span-2">
          <ErrorAlert error={create.error} />
        </div>
        <div className="flex gap-2">
          <Button type="submit" disabled={create.isPending}>
            {t('common.create')}
          </Button>
          <Button onClick={onDone}>{t('common.cancel')}</Button>
        </div>
      </form>
    </Card>
  );
}

/** IP público do servidor (DNS da plataforma), editável no cartão. */
function PublicIpForm({ server }: { server: Server }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [value, setValue] = useState(server.public_ipv4 ?? '');
  const save = useMutation({
    mutationFn: () => api.request('PATCH', `/api/servers/${server.id}`, { public_ipv4: value.trim() || null }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['servers'] }),
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    save.mutate();
  }
  return (
    <form className="flex items-end gap-2" onSubmit={submit}>
      <TextField
        label={t('servers.publicIp')}
        hint={t('servers.publicIpHint')}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
      />
      <Button type="submit" variant="secondary" disabled={save.isPending}>
        {t('servers.savePublicIp')}
      </Button>
      <ErrorAlert error={save.error} />
    </form>
  );
}

/** Limite de clientes do servidor, editável no cartão. */
function MaxSilosForm({ server }: { server: Server }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [value, setValue] = useState(server.max_silos === null ? '' : String(server.max_silos));
  const save = useMutation({
    mutationFn: () => api.request('PATCH', `/api/servers/${server.id}`, { max_silos: parseOptionalInt(value) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['servers'] }),
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    save.mutate();
  }
  return (
    <form className="flex items-end gap-2" onSubmit={submit}>
      <TextField
        label={t('servers.maxSilos')}
        hint={t('servers.maxSilosHint')}
        type="number"
        min={0}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
      />
      <Button type="submit" variant="secondary" disabled={save.isPending}>
        {t('servers.saveLimit')}
      </Button>
      <ErrorAlert error={save.error} />
    </form>
  );
}

export function ServersPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const query = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.request<{ data: Server[] }>('GET', '/api/servers'),
  });
  const measure = useMutation({
    mutationFn: (id: string) => api.request('POST', `/api/servers/${id}/measurements`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['servers'] }),
  });
  const update = useMutation({
    mutationFn: ({ id, status }: { id: string; status: Server['status'] }) =>
      api.request('PATCH', `/api/servers/${id}`, { status }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['servers'] }),
  });

  return (
    <>
      <PageHeader
        title={t('servers.title')}
        actions={
          <Button
            onClick={() => {
              setCreating(true);
            }}
          >
            {t('servers.new')}
          </Button>
        }
      />
      {creating && (
        <NewServerForm
          onDone={() => {
            setCreating(false);
          }}
        />
      )}
      <ErrorAlert error={query.error ?? measure.error ?? update.error} />
      <div className="grid gap-4 md:grid-cols-2">
        {query.data?.data.map((server) => (
          <Card key={server.id} className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">{server.name}</h2>
              <Badge tone={server.status === 'active' ? 'success' : 'neutral'}>
                {t(`servers.statuses.${server.status}`)}
              </Badge>
            </div>
            <p className="text-sm text-slate-600">
              {t(`servers.kinds.${server.kind}`)} {server.api_url && `· ${server.api_url}`}
            </p>
            <dl className="grid grid-cols-3 gap-2 text-sm">
              <div>
                <dt className="text-slate-500">{t('servers.memory')}</dt>
                <dd>
                  {pct(server.last_capacity?.memoryUsedPct)} / {server.max_memory_pct}%
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t('servers.disk')}</dt>
                <dd>
                  {pct(server.last_capacity?.diskUsedPct)} / {server.max_disk_pct}%
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t('servers.silos')}</dt>
                <dd>
                  {server.silos ?? 0} / {server.max_silos ?? t('servers.unlimited')}
                </dd>
              </div>
            </dl>
            <p className="text-xs text-slate-500">
              {server.last_capacity
                ? t('servers.lastMeasure', { date: formatDateTime(server.last_capacity.measuredAt) })
                : t('servers.notMeasured')}
            </p>
            {server.over_capacity && (
              <p className="text-sm text-red-700">{t('servers.overCapacity', { problem: server.over_capacity })}</p>
            )}
            <MaxSilosForm server={server} />
            {server.kind === 'easypanel' && <PublicIpForm server={server} />}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={measure.isPending}
                onClick={() => {
                  measure.mutate(server.id);
                }}
              >
                {t('servers.measure')}
              </Button>
              <SelectField
                label={t('common.actions')}
                className="min-w-40"
                value={server.status}
                onChange={(event) => {
                  update.mutate({ id: server.id, status: event.target.value as Server['status'] });
                }}
              >
                {(['active', 'draining', 'disabled'] as const).map((status) => (
                  <option key={status} value={status}>
                    {t(`servers.statuses.${status}`)}
                  </option>
                ))}
              </SelectField>
            </div>
          </Card>
        ))}
      </div>
    </>
  );
}
