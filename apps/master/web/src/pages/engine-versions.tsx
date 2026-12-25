import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ErrorAlert, PageHeader, Section } from '../components.tsx';
import { formatDateTime } from '../format.ts';

interface EngineVersion {
  id: string;
  version: string;
  image: string;
  notes: string | null;
  is_default: boolean;
  created_at: string;
  silos: number;
}

type ItemStatus = 'pending' | 'updating' | 'succeeded' | 'rolled_back' | 'failed' | 'skipped';

interface Rollout {
  id: string;
  kind: 'upgrade' | 'rollback';
  version: string | null;
  status: 'running' | 'completed' | 'halted';
  halt_reason: string | null;
  created_by: string;
  created_at: string;
  items?: { slug: string; status: ItemStatus; target_image: string; error: string | null }[];
}

const ROLLOUT_TONE = { running: 'warning', completed: 'success', halted: 'error' } as const;
const ITEM_TONE: Record<ItemStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  pending: 'neutral',
  updating: 'warning',
  succeeded: 'success',
  rolled_back: 'warning',
  failed: 'error',
  skipped: 'neutral',
};

function useVersions() {
  return useQuery({
    queryKey: ['engine-versions'],
    queryFn: () => api.request<{ data: EngineVersion[] }>('GET', '/api/engine-versions'),
  });
}

function RolloutDetail({ id }: { id: string }) {
  const { t } = useTranslation();
  const rollout = useQuery({
    queryKey: ['engine-rollout', id],
    queryFn: () => api.request<Rollout>('GET', `/api/engine-rollouts/${id}`),
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 3000 : false),
  });
  return (
    <ul className="mt-2 flex flex-col gap-1 pl-4 text-sm">
      {rollout.data?.items?.map((item) => (
        <li key={item.slug} className="flex flex-wrap items-center gap-2">
          <span className="font-mono">{item.slug}</span>
          <Badge tone={ITEM_TONE[item.status]}>{t(`engineVersions.itemStatus.${item.status}`)}</Badge>
          {item.error && <span className="text-xs text-red-700">{item.error}</span>}
        </li>
      ))}
    </ul>
  );
}

export function EngineVersionsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const versions = useVersions();
  const rollouts = useQuery({
    queryKey: ['engine-rollouts'],
    queryFn: () => api.request<{ data: Rollout[] }>('GET', '/api/engine-rollouts'),
    refetchInterval: (query) => (query.state.data?.data.some((r) => r.status === 'running') ? 3000 : false),
  });
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['engine-versions'] });
    await queryClient.invalidateQueries({ queryKey: ['engine-rollouts'] });
  };
  const [form, setForm] = useState({ version: '', image: '', notes: '', isDefault: false });
  const [wave, setWave] = useState('1');
  const [open, setOpen] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () =>
      api.request('POST', '/api/engine-versions', {
        version: form.version.trim(),
        image: form.image.trim(),
        notes: form.notes.trim() || null,
        is_default: form.isDefault,
      }),
    onSuccess: async () => {
      setForm({ version: '', image: '', notes: '', isDefault: false });
      await refresh();
    },
  });
  const makeDefault = useMutation({
    mutationFn: (id: string) => api.request('PUT', `/api/engine-versions/${id}/default`),
    onSuccess: refresh,
  });
  const startWave = useMutation({
    mutationFn: (id: string) => api.request('POST', `/api/engine-versions/${id}/rollouts`, { wave_size: Number(wave) }),
    onSuccess: refresh,
  });
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }
  return (
    <>
      <PageHeader title={t('engineVersions.title')} />
      <p className="mb-4 max-w-3xl text-sm text-slate-600">{t('engineVersions.intro')}</p>
      <div className="flex flex-col gap-6">
        <Section title={t('engineVersions.register')}>
          <form className="grid gap-4 md:grid-cols-2" onSubmit={submit}>
            <TextField
              label={t('engineVersions.version')}
              hint={t('engineVersions.versionHint')}
              required
              value={form.version}
              onChange={(event) => {
                setForm({ ...form, version: event.target.value });
              }}
            />
            <TextField
              label={t('engineVersions.image')}
              required
              placeholder="ghcr.io/dono/argos-engine:1.4.0"
              value={form.image}
              onChange={(event) => {
                setForm({ ...form, image: event.target.value });
              }}
            />
            <TextField
              label={t('engineVersions.notes')}
              value={form.notes}
              onChange={(event) => {
                setForm({ ...form, notes: event.target.value });
              }}
            />
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.isDefault}
                onChange={(event) => {
                  setForm({ ...form, isDefault: event.target.checked });
                }}
              />
              {t('engineVersions.isDefault')}
            </label>
            <div className="md:col-span-2">
              <ErrorAlert error={create.error} />
              <Button type="submit" disabled={create.isPending}>
                {t('engineVersions.save')}
              </Button>
            </div>
          </form>
        </Section>

        <Section title={t('engineVersions.list')}>
          <ErrorAlert error={versions.error ?? makeDefault.error ?? startWave.error} />
          <div className="mb-3 max-w-xs">
            <TextField
              label={t('engineVersions.waveSize')}
              hint={t('engineVersions.waveHint')}
              type="number"
              min={1}
              value={wave}
              onChange={(event) => {
                setWave(event.target.value);
              }}
            />
          </div>
          <ul className="flex flex-col gap-3 text-sm">
            {versions.data?.data.map((version) => (
              <li key={version.id} className="flex flex-wrap items-center gap-3 border-b border-slate-100 pb-3">
                <span className="font-semibold">{version.version}</span>
                {version.is_default && <Badge tone="success">{t('engineVersions.default')}</Badge>}
                <span className="font-mono text-xs text-slate-500">{version.image}</span>
                <span className="text-slate-600">{t('engineVersions.silos', { count: version.silos })}</span>
                {version.notes && <span className="text-slate-500">{version.notes}</span>}
                <span className="ml-auto flex gap-2">
                  {!version.is_default && (
                    <Button
                      variant="secondary"
                      disabled={makeDefault.isPending}
                      onClick={() => {
                        makeDefault.mutate(version.id);
                      }}
                    >
                      {t('engineVersions.makeDefault')}
                    </Button>
                  )}
                  <Button
                    disabled={startWave.isPending}
                    onClick={() => {
                      startWave.mutate(version.id);
                    }}
                  >
                    {t('engineVersions.startWave')}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </Section>

        <Section title={t('engineVersions.rollouts')}>
          <ul className="flex flex-col gap-2 text-sm">
            {rollouts.data?.data.map((rollout) => (
              <li key={rollout.id}>
                <button
                  type="button"
                  className="flex flex-wrap items-center gap-2 text-left"
                  onClick={() => {
                    setOpen(open === rollout.id ? null : rollout.id);
                  }}
                >
                  <span>{formatDateTime(rollout.created_at)}</span>
                  <span>{t(`engineVersions.kind.${rollout.kind}`)}</span>
                  {rollout.version && <span className="font-semibold">{rollout.version}</span>}
                  <Badge tone={ROLLOUT_TONE[rollout.status]}>
                    {t(`engineVersions.rolloutStatus.${rollout.status}`)}
                  </Badge>
                  <span className="text-slate-500">{rollout.created_by}</span>
                </button>
                {rollout.halt_reason && <p className="text-xs text-red-700">{rollout.halt_reason}</p>}
                {open === rollout.id && <RolloutDetail id={rollout.id} />}
              </li>
            ))}
          </ul>
        </Section>
      </div>
    </>
  );
}

/** Versão do engine do cliente, atualização, rollback e backup sob demanda (página do cliente). */
export function TenantEngineSection({
  tenantId,
  image,
  version,
}: {
  tenantId: string;
  image: string;
  version: string | null;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const versions = useVersions();
  const [target, setTarget] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });
  const upgrade = useMutation({
    mutationFn: () =>
      api.request<Rollout>('POST', `/api/engine-versions/${target}/rollouts`, { tenant_ids: [tenantId] }),
    onSuccess: refresh,
  });
  const rollback = useMutation({
    mutationFn: () => api.request<Rollout>('POST', `/api/tenants/${tenantId}/engine-rollbacks`),
    onSuccess: refresh,
  });
  const backup = useMutation({
    mutationFn: () => api.request('POST', `/api/tenants/${tenantId}/backups`),
  });
  const result = upgrade.data ?? rollback.data;
  return (
    <Section title={t('engineVersions.tenantTitle')}>
      <p className="text-sm">
        {t('engineVersions.current')}: <span className="font-semibold">{version ?? '—'}</span>{' '}
        <span className="font-mono text-xs text-slate-500">{image}</span>
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <SelectField
          label={t('engineVersions.updateTo')}
          value={target}
          onChange={(event) => {
            setTarget(event.target.value);
          }}
        >
          <option value="">—</option>
          {versions.data?.data
            .filter((v) => v.image !== image)
            .map((v) => (
              <option key={v.id} value={v.id}>
                {v.version}
              </option>
            ))}
        </SelectField>
        <Button
          disabled={target === '' || upgrade.isPending}
          onClick={() => {
            upgrade.mutate();
          }}
        >
          {t('engineVersions.update')}
        </Button>
        <Button
          variant="secondary"
          disabled={rollback.isPending}
          onClick={() => {
            rollback.mutate();
          }}
        >
          {t('engineVersions.rollback')}
        </Button>
        <Button
          variant="secondary"
          disabled={backup.isPending}
          onClick={() => {
            backup.mutate();
          }}
        >
          {t('engineVersions.forceBackup')}
        </Button>
      </div>
      {result && (
        <p className="mt-2 text-sm">
          <Badge tone={ROLLOUT_TONE[result.status]}>{t(`engineVersions.rolloutStatus.${result.status}`)}</Badge>{' '}
          {result.halt_reason}
        </p>
      )}
      {backup.isSuccess && <p className="mt-2 text-sm text-green-700">{t('engineVersions.backupRequested')}</p>}
      <ErrorAlert error={upgrade.error ?? rollback.error ?? backup.error} />
    </Section>
  );
}
