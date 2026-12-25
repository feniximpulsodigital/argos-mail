import { Alert, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ErrorAlert, PageHeader, Section } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { RETENTION_KEYS, type RetentionKey, type RetentionSettings } from '../ecosystem-api.ts';

type Draft = Record<RetentionKey, string>;

function toDraft(settings: RetentionSettings): Draft {
  const draft = {} as Draft;
  for (const key of RETENTION_KEYS) draft[key] = settings[key] === null ? '' : String(settings[key]);
  return draft;
}

export function RetentionPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('retention');
  const settings = useQuery({
    queryKey: key,
    queryFn: () => api.request<RetentionSettings>('GET', '/v1/workspace/retention'),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => {
    if (settings.data) setDraft(toDraft(settings.data));
  }, [settings.data]);
  const save = useMutation({
    mutationFn: (value: Draft) => {
      const body: Record<string, number | null> = {};
      for (const field of RETENTION_KEYS) body[field] = value[field].trim() === '' ? null : Number(value[field]);
      return api.request<RetentionSettings>('PUT', '/v1/workspace/retention', body);
    },
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
    },
  });
  const writable = can('settings.write');
  const data = settings.data;
  return (
    <>
      <PageHeader title={t('retention.title')} intro={t('retention.intro')} />
      <ErrorAlert error={settings.error} />
      {data && draft && (
        <Section>
          <form
            className="flex max-w-xl flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate(draft);
            }}
          >
            {data.plan_messages_days !== null && (
              <Alert tone="info">{t('retention.planLimit', { days: data.plan_messages_days })}</Alert>
            )}
            {RETENTION_KEYS.map((field) => (
              <TextField
                key={field}
                label={`${t(`retention.fields.${field}`)} (${t('retention.days')})`}
                hint={
                  field === 'messages_days' || field === 'inactive_contacts_days'
                    ? t(`retention.hints.${field}`)
                    : undefined
                }
                type="number"
                min={1}
                max={3650}
                placeholder={t('retention.keep')}
                disabled={!writable}
                value={draft[field]}
                onChange={(event) => {
                  setDraft({ ...draft, [field]: event.target.value });
                }}
              />
            ))}
            {data.effective_messages_days !== null && (
              <p className="text-sm text-slate-600">
                {t('retention.effective', { days: data.effective_messages_days })}
              </p>
            )}
            <ErrorAlert error={save.error} />
            {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
            {writable && (
              <div>
                <Button type="submit" disabled={save.isPending}>
                  {t('common.save')}
                </Button>
              </div>
            )}
          </form>
        </Section>
      )}
    </>
  );
}
