import { Badge, Button, SelectField, TextAreaField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { ErrorAlert, PageHeader, Section } from '../components.tsx';
import { formatDateTime } from '../format.ts';

interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  starts_at: string;
  ends_at: string | null;
}

const TONES = { info: 'info', warning: 'warning', critical: 'error' } as const;

/** `datetime-local` (horário do navegador) → ISO com fuso. */
function toIso(local: string): string | null {
  return local ? new Date(local).toISOString() : null;
}

function nowLocal(): string {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  return now.toISOString().slice(0, 16);
}

export function AnnouncementsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [severity, setSeverity] = useState<Announcement['severity']>('info');
  const [startsAt, setStartsAt] = useState(nowLocal());
  const [endsAt, setEndsAt] = useState('');
  const [pushed, setPushed] = useState<number | null>(null);

  const list = useQuery({
    queryKey: ['announcements'],
    queryFn: () => api.request<{ data: Announcement[] }>('GET', '/api/announcements'),
  });
  const create = useMutation({
    mutationFn: () =>
      api.request<{ pushed: number }>('POST', '/api/announcements', {
        title,
        body,
        severity,
        starts_at: toIso(startsAt),
        ends_at: toIso(endsAt),
      }),
    onSuccess: async (result) => {
      setPushed(result.pushed);
      setTitle('');
      setBody('');
      setEndsAt('');
      await queryClient.invalidateQueries({ queryKey: ['announcements'] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/api/announcements/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['announcements'] }),
  });

  function submit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <>
      <PageHeader title={t('announcements.title')} />
      <p className="mb-4 max-w-2xl text-sm text-slate-600">{t('announcements.intro')}</p>
      <ErrorAlert error={list.error ?? create.error ?? remove.error} />
      <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
        <Section title={t('announcements.new')}>
          <form className="flex flex-col gap-3" onSubmit={submit}>
            <TextField
              label={t('announcements.fieldTitle')}
              required
              maxLength={200}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
            <TextAreaField
              label={t('announcements.fieldBody')}
              required
              rows={4}
              maxLength={5000}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
              }}
            />
            <SelectField
              label={t('announcements.fieldSeverity')}
              value={severity}
              onChange={(e) => {
                setSeverity(e.target.value as Announcement['severity']);
              }}
            >
              {(['info', 'warning', 'critical'] as const).map((s) => (
                <option key={s} value={s}>
                  {t(`announcements.severity.${s}`)}
                </option>
              ))}
            </SelectField>
            <div className="grid grid-cols-2 gap-3">
              <TextField
                type="datetime-local"
                label={t('announcements.fieldStarts')}
                required
                value={startsAt}
                onChange={(e) => {
                  setStartsAt(e.target.value);
                }}
              />
              <TextField
                type="datetime-local"
                label={t('announcements.fieldEnds')}
                hint={t('announcements.fieldEndsHint')}
                value={endsAt}
                onChange={(e) => {
                  setEndsAt(e.target.value);
                }}
              />
            </div>
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={create.isPending}>
                {t('announcements.publish')}
              </Button>
              {pushed !== null && (
                <span className="text-sm text-slate-600">{t('announcements.pushed', { count: pushed })}</span>
              )}
            </div>
          </form>
        </Section>
        <Section title={t('announcements.list')}>
          {list.data?.data.length === 0 && <p className="text-sm text-slate-500">{t('announcements.empty')}</p>}
          <ul className="flex flex-col gap-3">
            {list.data?.data.map((a) => (
              <li key={a.id} className="rounded-md border border-slate-200 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-col gap-1">
                    <span className="flex items-center gap-2 font-medium">
                      <Badge tone={TONES[a.severity]}>{t(`announcements.severity.${a.severity}`)}</Badge>
                      {a.title}
                    </span>
                    <p className="text-sm whitespace-pre-line text-slate-700">{a.body}</p>
                    <p className="text-xs text-slate-500">
                      {t('announcements.period', {
                        start: formatDateTime(a.starts_at),
                        end: a.ends_at ? formatDateTime(a.ends_at) : t('announcements.noEnd'),
                      })}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    disabled={remove.isPending}
                    onClick={() => {
                      remove.mutate(a.id);
                    }}
                  >
                    {t('announcements.remove')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Section>
      </div>
    </>
  );
}
