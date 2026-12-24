import { Badge, Button } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type ContactImport, type ImportUpload } from '../api.ts';
import { Cell, Checkbox, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import { useFields, useLists } from './contacts.tsx';

const BASE_TARGETS = ['email', 'first_name', 'last_name', 'phone', 'external_id', 'language', 'timezone'] as const;
const ADDRESS_TARGETS = ['street', 'number', 'complement', 'district', 'city', 'state', 'postal_code', 'country'];

const STATUS_TONES: Record<ContactImport['status'], 'success' | 'warning' | 'error' | 'info' | 'neutral'> = {
  uploaded: 'neutral',
  queued: 'info',
  running: 'info',
  completed: 'success',
  failed: 'error',
};

function MappingForm({ upload, onStarted }: { upload: ImportUpload; onStarted: () => void }) {
  const { t } = useTranslation();
  const fields = useFields();
  const lists = useLists();
  const [columns, setColumns] = useState<Record<string, string>>(() =>
    Object.fromEntries(upload.header.map((column) => [column, upload.suggested_mapping[column] ?? 'ignore'])),
  );
  const [listIds, setListIds] = useState<string[]>([]);
  const [updateExisting, setUpdateExisting] = useState(true);
  const start = useMutation({
    mutationFn: () =>
      api.request('PUT', `/v1/contact-imports/${upload.id}/mapping`, {
        columns,
        list_ids: listIds,
        update_existing: updateExisting,
      }),
    onSuccess: onStarted,
  });
  const hasEmail = Object.values(columns).includes('email');

  return (
    <Section title={t('imports.mapping', { count: upload.total_rows })}>
      <p className="mb-4 text-sm text-slate-600">{t('imports.mappingIntro')}</p>
      <Table head={[t('imports.column'), t('imports.sample'), t('imports.target')]}>
        {upload.header.map((column, index) => (
          <tr key={column}>
            <Cell className="font-medium">{column}</Cell>
            <Cell className="max-w-xs truncate text-xs text-slate-500">
              {upload.preview
                .map((row) => row[index] ?? '')
                .filter(Boolean)
                .slice(0, 3)
                .join(' · ')}
            </Cell>
            <Cell>
              <select
                aria-label={t('imports.targetFor', { column })}
                className="rounded-md border border-slate-300 px-2 py-1 text-sm"
                value={columns[column] ?? 'ignore'}
                onChange={(event) => {
                  setColumns({ ...columns, [column]: event.target.value });
                }}
              >
                <option value="ignore">{t('imports.ignore')}</option>
                <optgroup label={t('imports.groupContact')}>
                  {BASE_TARGETS.map((target) => (
                    <option key={target} value={target}>
                      {t(`imports.targets.${target}`)}
                    </option>
                  ))}
                </optgroup>
                <optgroup label={t('imports.groupAddress')}>
                  {ADDRESS_TARGETS.map((target) => (
                    <option key={target} value={`address.${target}`}>
                      {t(`imports.address.${target}`)}
                    </option>
                  ))}
                </optgroup>
                {(fields.data?.data.length ?? 0) > 0 && (
                  <optgroup label={t('imports.groupCustom')}>
                    {fields.data?.data.map((f) => (
                      <option key={f.key} value={`custom.${f.key}`}>
                        {f.label}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </Cell>
          </tr>
        ))}
      </Table>
      <div className="mt-4 flex flex-col gap-3">
        {(lists.data?.data.length ?? 0) > 0 && (
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-sm font-medium">{t('imports.addToLists')}</legend>
            {lists.data?.data.map((list) => (
              <Checkbox
                key={list.id}
                label={list.name}
                checked={listIds.includes(list.id)}
                onChange={(checked) => {
                  setListIds(checked ? [...listIds, list.id] : listIds.filter((id) => id !== list.id));
                }}
              />
            ))}
            <p className="text-xs text-slate-500">{t('imports.listsHint')}</p>
          </fieldset>
        )}
        <Checkbox
          label={t('imports.updateExisting')}
          hint={t('imports.updateExistingHint')}
          checked={updateExisting}
          onChange={setUpdateExisting}
        />
        {!hasEmail && <p className="text-sm text-red-700">{t('imports.needsEmail')}</p>}
        <ErrorAlert error={start.error} />
        <div>
          <Button
            disabled={!hasEmail || start.isPending}
            onClick={() => {
              start.mutate();
            }}
          >
            {t('imports.start')}
          </Button>
        </div>
      </div>
    </Section>
  );
}

function ImportRow({ item }: { item: ContactImport }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const key = useWorkspaceKey('import', item.id);
  const detail = useQuery({
    queryKey: key,
    queryFn: () => api.request<ContactImport>('GET', `/v1/contact-imports/${item.id}`),
    enabled: open,
  });
  const done = item.status === 'completed' || item.status === 'failed';
  return (
    <>
      <tr>
        <Cell className="font-medium">{item.filename}</Cell>
        <Cell>
          <Badge tone={STATUS_TONES[item.status]}>{t(`imports.status.${item.status}`)}</Badge>
        </Cell>
        <Cell>
          {item.processed_rows.toLocaleString('pt-BR')} / {item.total_rows.toLocaleString('pt-BR')}
        </Cell>
        <Cell className="text-xs">
          {t('imports.counts', { created: item.created, updated: item.updated, skipped: item.skipped })}
          {item.errors_count > 0 && (
            <span className="block text-red-700">{t('imports.errorsCount', { count: item.errors_count })}</span>
          )}
        </Cell>
        <Cell className="text-xs">
          {formatDateTime(item.created_at)}
          {item.duration_ms !== null && (
            <span className="block text-slate-500">
              {t('imports.duration', { seconds: (item.duration_ms / 1000).toFixed(1) })}
            </span>
          )}
        </Cell>
        <Cell>
          {done && (item.errors_count > 0 || item.failure) && (
            <button
              type="button"
              className="text-sm text-brand-700 underline"
              onClick={() => {
                setOpen(!open);
              }}
            >
              {open ? t('imports.hideReport') : t('imports.showReport')}
            </button>
          )}
        </Cell>
      </tr>
      {open && (
        <tr>
          <td colSpan={6} className="bg-slate-50 px-4 py-3 text-xs">
            {item.failure && <p className="mb-2 text-red-700">{item.failure}</p>}
            <ErrorAlert error={detail.error} />
            <ul className="flex flex-col gap-1">
              {(detail.data?.errors ?? []).map((e) => (
                <li key={`${String(e.row)}-${e.message}`}>
                  {t('imports.rowError', { row: e.row, message: e.message })}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}

export function ImportsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('imports');
  const [upload, setUpload] = useState<ImportUpload | null>(null);
  const imports = useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: ContactImport[] }>('GET', '/v1/contact-imports'),
    refetchInterval: (query) =>
      query.state.data?.data.some((i) => i.status === 'queued' || i.status === 'running') ? 2000 : false,
  });
  const send = useMutation({
    mutationFn: (file: File) =>
      api.request<ImportUpload>('POST', `/v1/contact-imports?filename=${encodeURIComponent(file.name)}`, undefined, {
        raw: { body: file, contentType: 'text/csv' },
      }),
    onSuccess: setUpload,
  });
  const rows = imports.data?.data ?? [];

  return (
    <>
      <PageHeader title={t('imports.title')} intro={t('imports.intro')} />
      <div className="flex flex-col gap-4">
        {upload ? (
          <MappingForm
            upload={upload}
            onStarted={() => {
              setUpload(null);
              void queryClient.invalidateQueries({ queryKey: key });
            }}
          />
        ) : (
          <Section title={t('imports.upload')}>
            <label className="flex flex-col gap-2 text-sm">
              <span className="text-slate-600">{t('imports.uploadHint')}</span>
              <input
                type="file"
                accept=".csv,text/csv"
                disabled={send.isPending}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) send.mutate(file);
                  event.target.value = '';
                }}
              />
            </label>
            {send.isPending && <p className="mt-2 text-sm">{t('imports.uploading')}</p>}
            <ErrorAlert error={send.error} />
          </Section>
        )}
        <Section title={t('imports.history')}>
          <ErrorAlert error={imports.error} />
          <Table
            head={[
              t('imports.file'),
              t('imports.state'),
              t('imports.rows'),
              t('imports.result'),
              t('imports.when'),
              '',
            ]}
            empty={imports.isSuccess && rows.length === 0 && <Empty>{t('imports.empty')}</Empty>}
          >
            {rows
              .filter((item) => item.status !== 'uploaded')
              .map((item) => (
                <ImportRow key={item.id} item={item} />
              ))}
          </Table>
        </Section>
      </div>
    </>
  );
}
