import { Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type FieldType } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { useFields } from './contacts.tsx';

const TYPES: FieldType[] = ['text', 'number', 'date', 'json'];

export function FieldsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('fields');
  const fields = useFields();
  const [form, setForm] = useState({ key: '', label: '', type: 'text' as FieldType });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const create = useMutation({
    mutationFn: () => api.request('POST', '/v1/custom-fields', form),
    onSuccess: async () => {
      setForm({ key: '', label: '', type: 'text' });
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/custom-fields/${id}`),
    onSuccess: refresh,
  });
  const rows = fields.data?.data ?? [];
  return (
    <>
      <PageHeader title={t('fields.title')} intro={t('fields.intro')} />
      <div className="flex flex-col gap-4">
        {can('contacts.write') && (
          <Section title={t('fields.new')}>
            <form
              className="grid gap-3 md:grid-cols-3"
              onSubmit={(event) => {
                event.preventDefault();
                create.mutate();
              }}
            >
              <TextField
                label={t('fields.label')}
                required
                value={form.label}
                onChange={(event) => {
                  const label = event.target.value;
                  const suggested = suggestedKey(label);
                  setForm({
                    ...form,
                    label,
                    key: form.key === '' || form.key === suggestedKey(form.label) ? suggested : form.key,
                  });
                }}
              />
              <TextField
                label={t('fields.key')}
                hint={t('fields.keyHint')}
                required
                value={form.key}
                onChange={(event) => {
                  setForm({ ...form, key: event.target.value });
                }}
              />
              <SelectField
                label={t('fields.type')}
                value={form.type}
                onChange={(event) => {
                  setForm({ ...form, type: event.target.value as FieldType });
                }}
              >
                {TYPES.map((type) => (
                  <option key={type} value={type}>
                    {t(`fields.types.${type}`)}
                  </option>
                ))}
              </SelectField>
              <div className="md:col-span-3">
                <ErrorAlert error={create.error} />
              </div>
              <div>
                <Button type="submit" disabled={create.isPending}>
                  {t('common.create')}
                </Button>
              </div>
            </form>
          </Section>
        )}
        <Section>
          <ErrorAlert error={fields.error ?? remove.error} />
          <Table
            head={[t('fields.label'), t('fields.key'), t('fields.type'), '']}
            empty={fields.isSuccess && rows.length === 0 && <Empty>{t('fields.empty')}</Empty>}
          >
            {rows.map((f) => (
              <tr key={f.id}>
                <Cell className="font-medium">{f.label}</Cell>
                <Cell>
                  <code className="text-xs">{f.key}</code>
                </Cell>
                <Cell>{t(`fields.types.${f.type}`)}</Cell>
                <Cell>
                  {can('contacts.write') && (
                    <ConfirmButton
                      label={t('common.delete')}
                      busy={remove.isPending}
                      onConfirm={() => {
                        remove.mutate(f.id);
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

function suggestedKey(label: string): string {
  return label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'c_$1')
    .slice(0, 50);
}
