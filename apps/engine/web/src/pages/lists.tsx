import { Badge, Button, SelectField, TextAreaField, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type ListMember, type MailingList, type Page, type SubscriptionStatus } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime, fullName } from '../format.ts';
import { useLists } from './contacts.tsx';

const STATUSES: SubscriptionStatus[] = ['active', 'pending', 'unsubscribed', 'bounced', 'complained'];
const STATUS_TONES: Record<SubscriptionStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  active: 'success',
  pending: 'warning',
  unsubscribed: 'neutral',
  bounced: 'error',
  complained: 'error',
};

interface ListFormValue {
  name: string;
  description: string;
  visibility: 'public' | 'private';
  double_opt_in: boolean;
}

function ListFields({ value, onChange }: { value: ListFormValue; onChange: (value: ListFormValue) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <TextField
        label={t('lists.name')}
        required
        value={value.name}
        onChange={(event) => {
          onChange({ ...value, name: event.target.value });
        }}
      />
      <TextAreaField
        label={t('lists.description')}
        rows={2}
        value={value.description}
        onChange={(event) => {
          onChange({ ...value, description: event.target.value });
        }}
      />
      <SelectField
        label={t('lists.visibility')}
        hint={t('lists.visibilityHint')}
        value={value.visibility}
        onChange={(event) => {
          onChange({ ...value, visibility: event.target.value as ListFormValue['visibility'] });
        }}
      >
        <option value="private">{t('lists.private')}</option>
        <option value="public">{t('lists.public')}</option>
      </SelectField>
      <Checkbox
        label={t('lists.doubleOptIn')}
        hint={t('lists.doubleOptInHint')}
        checked={value.double_opt_in}
        onChange={(checked) => {
          onChange({ ...value, double_opt_in: checked });
        }}
      />
    </>
  );
}

const toBody = (value: ListFormValue) => ({
  name: value.name,
  description: value.description.trim() === '' ? null : value.description,
  visibility: value.visibility,
  double_opt_in: value.double_opt_in,
});

export function ListsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const lists = useLists();
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<ListFormValue>({
    name: '',
    description: '',
    visibility: 'private',
    double_opt_in: true,
  });
  const create = useMutation({
    mutationFn: () => api.request<MailingList>('POST', '/v1/lists', toBody(form)),
    onSuccess: (list) => navigate({ to: '/lists/$listId', params: { listId: list.id } }),
  });
  const rows = lists.data?.data ?? [];
  return (
    <>
      <PageHeader
        title={t('lists.title')}
        intro={t('lists.intro')}
        actions={
          can('lists.write') && (
            <Button
              onClick={() => {
                setCreating(!creating);
              }}
            >
              {creating ? t('common.cancel') : t('lists.new')}
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-4">
        {creating && (
          <Section title={t('lists.new')}>
            <form
              className="flex max-w-xl flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                create.mutate();
              }}
            >
              <ListFields value={form} onChange={setForm} />
              <ErrorAlert error={create.error} />
              <div>
                <Button type="submit" disabled={create.isPending}>
                  {t('common.create')}
                </Button>
              </div>
            </form>
          </Section>
        )}
        <Section>
          <ErrorAlert error={lists.error} />
          <Table
            head={[t('lists.name'), t('lists.active'), t('lists.pending'), t('lists.unsubscribed'), t('lists.options')]}
            empty={lists.isSuccess && rows.length === 0 && <Empty>{t('lists.empty')}</Empty>}
          >
            {rows.map((list) => (
              <tr key={list.id}>
                <Cell>
                  <Link
                    to="/lists/$listId"
                    params={{ listId: list.id }}
                    className="font-medium text-brand-700 hover:underline"
                  >
                    {list.name}
                  </Link>
                  {list.description && <p className="text-xs text-slate-500">{list.description}</p>}
                </Cell>
                <Cell>{list.counts?.active ?? 0}</Cell>
                <Cell>{list.counts?.pending ?? 0}</Cell>
                <Cell>
                  {(list.counts?.unsubscribed ?? 0) + (list.counts?.bounced ?? 0) + (list.counts?.complained ?? 0)}
                </Cell>
                <Cell>
                  <span className="flex flex-wrap gap-1">
                    <Badge>{list.visibility === 'public' ? t('lists.public') : t('lists.private')}</Badge>
                    {list.double_opt_in && <Badge tone="info">{t('lists.doubleOptIn')}</Badge>}
                  </span>
                </Cell>
              </tr>
            ))}
          </Table>
        </Section>
      </div>
    </>
  );
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Formulário HTML para colar no site do cliente (o envio vai direto para o silo). */
function formSnippet(
  formUrl: string,
  siteKey: string | null,
  labels: { email: string; name: string; submit: string },
): string {
  const captcha = siteKey
    ? `\n  <div class="cf-turnstile" data-sitekey="${escapeAttr(siteKey)}"></div>\n  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : '';
  return `<form action="${escapeAttr(formUrl)}" method="post">
  <input type="email" name="email" placeholder="${escapeAttr(labels.email)}" required>
  <input type="text" name="first_name" placeholder="${escapeAttr(labels.name)}">${captcha}
  <!-- opcional: <input type="hidden" name="redirect_to" value="https://seusite.com.br/obrigado"> -->
  <button type="submit">${escapeAttr(labels.submit)}</button>
</form>`;
}

function Members({ listId }: { listId: string }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<SubscriptionStatus | ''>('');
  const key = useWorkspaceKey('list-members', listId, status);
  const members = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (status) params.set('status', status);
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<ListMember>>('GET', `/v1/lists/${listId}/subscriptions?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const listKey = useWorkspaceKey('list', listId);
  const unsubscribe = useMutation({
    mutationFn: (contactId: string) => api.request('DELETE', `/v1/lists/${listId}/subscriptions/${contactId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: key });
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });
  const rows = members.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <Section
      title={t('lists.members')}
      actions={
        <SelectField
          label={t('lists.filterStatus')}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value as SubscriptionStatus | '');
          }}
        >
          <option value="">{t('lists.allStatuses')}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`subscriptionStatus.${s}`)}
            </option>
          ))}
        </SelectField>
      }
    >
      <ErrorAlert error={members.error ?? unsubscribe.error} />
      <Table
        head={[t('contacts.email'), t('contacts.name'), t('lists.status'), t('lists.source'), t('lists.since'), '']}
        empty={members.isSuccess && rows.length === 0 && <Empty>{t('lists.noMembers')}</Empty>}
      >
        {rows.map((m) => (
          <tr key={m.contact_id}>
            <Cell>
              <Link
                to="/contacts/$contactId"
                params={{ contactId: m.contact_id }}
                className="text-brand-700 hover:underline"
              >
                {m.email}
              </Link>
            </Cell>
            <Cell>{fullName(m) || '—'}</Cell>
            <Cell>
              <Badge tone={STATUS_TONES[m.status]}>{t(`subscriptionStatus.${m.status}`)}</Badge>
            </Cell>
            <Cell>
              {m.source.startsWith('import:')
                ? t('sources.import')
                : t(`sources.${m.source}`, { defaultValue: m.source })}
            </Cell>
            <Cell>{formatDateTime(m.created_at)}</Cell>
            <Cell>
              {can('lists.write') && (m.status === 'active' || m.status === 'pending') && (
                <ConfirmButton
                  label={t('lists.unsubscribe')}
                  busy={unsubscribe.isPending}
                  onConfirm={() => {
                    unsubscribe.mutate(m.contact_id);
                  }}
                />
              )}
            </Cell>
          </tr>
        ))}
      </Table>
      {members.hasNextPage && (
        <Button className="mt-3" variant="secondary" onClick={() => void members.fetchNextPage()}>
          {t('common.loadMore')}
        </Button>
      )}
    </Section>
  );
}

function ListSettings({ list }: { list: MailingList }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('list', list.id);
  const listsKey = useWorkspaceKey('lists');
  const [form, setForm] = useState<ListFormValue>({
    name: list.name,
    description: list.description ?? '',
    visibility: list.visibility,
    double_opt_in: list.double_opt_in,
  });
  const save = useMutation({
    mutationFn: () => api.request<MailingList>('PATCH', `/v1/lists/${list.id}`, toBody(form)),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: key });
      await queryClient.invalidateQueries({ queryKey: listsKey });
    },
  });
  return (
    <Section title={t('lists.settings')}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <ListFields value={form} onChange={setForm} />
        <ErrorAlert error={save.error} />
        {save.isSuccess && <p className="text-sm text-green-700">{t('common.saved')}</p>}
        <div>
          <Button type="submit" disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

export function ListDetailPage() {
  const { t } = useTranslation();
  const { listId = '' } = useParams({ strict: false });
  const { can, workspace } = useConsole();
  const navigate = useNavigate();
  const key = useWorkspaceKey('list', listId);
  const list = useQuery({ queryKey: key, queryFn: () => api.request<MailingList>('GET', `/v1/lists/${listId}`) });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/lists/${listId}`),
    onSuccess: () => navigate({ to: '/lists' }),
  });
  if (!list.data) return <ErrorAlert error={list.error} />;
  const data = list.data;
  const snippet = data.form_url
    ? formSnippet(data.form_url, workspace?.turnstile_site_key ?? null, {
        email: t('lists.snippetEmail'),
        name: t('lists.snippetName'),
        submit: t('lists.snippetSubmit'),
      })
    : '';
  return (
    <>
      <PageHeader
        title={data.name}
        intro={data.description}
        actions={
          <>
            <Link to="/lists">
              <Button variant="secondary">{t('common.back')}</Button>
            </Link>
            {can('lists.write') && (
              <ConfirmButton
                label={t('lists.delete')}
                confirmLabel={t('lists.deleteConfirm')}
                busy={remove.isPending}
                onConfirm={() => {
                  remove.mutate();
                }}
              />
            )}
          </>
        }
      />
      <ErrorAlert error={remove.error} />
      <div className="mb-4 flex flex-wrap gap-2">
        {STATUSES.map((s) => (
          <Badge key={s} tone={STATUS_TONES[s]}>
            {t(`subscriptionStatus.${s}`)}: {data.counts?.[s] ?? 0}
          </Badge>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
        <Members listId={data.id} />
        <div className="flex flex-col gap-4">
          {can('lists.write') && <ListSettings key={data.name + data.visibility} list={data} />}
          {data.visibility === 'public' && data.form_url && (
            <Section title={t('lists.form')}>
              <p className="mb-2 text-sm text-slate-600">{t('lists.formIntro')}</p>
              <textarea
                readOnly
                className="h-56 w-full rounded-md border border-slate-300 p-2 font-mono text-xs"
                value={snippet}
              />
              <p className="mt-2 text-xs text-slate-500">
                {workspace?.turnstile_configured ? t('lists.formCaptchaOn') : t('lists.formCaptchaOff')}
              </p>
              <a
                className="mt-2 inline-block text-sm text-brand-700 underline"
                href={`/public/lists/${data.id}/form`}
                target="_blank"
                rel="noreferrer"
              >
                {t('lists.formHosted')}
              </a>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
