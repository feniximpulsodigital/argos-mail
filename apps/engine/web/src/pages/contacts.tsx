import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Contact, type ContactEvent, type CustomField, type MailingList, type Page } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime, fullName } from '../format.ts';

export function useLists() {
  const key = useWorkspaceKey('lists');
  return useQuery({ queryKey: key, queryFn: () => api.request<{ data: MailingList[] }>('GET', '/v1/lists') });
}

export function useFields() {
  const key = useWorkspaceKey('fields');
  return useQuery({ queryKey: key, queryFn: () => api.request<{ data: CustomField[] }>('GET', '/v1/custom-fields') });
}

function NewContactForm({ onCreated }: { onCreated: (contact: Contact) => void }) {
  const { t } = useTranslation();
  const [form, setForm] = useState({ email: '', first_name: '', last_name: '', phone: '' });
  const create = useMutation({
    mutationFn: () =>
      api.request<Contact>('POST', '/v1/contacts', {
        email: form.email,
        first_name: form.first_name || null,
        last_name: form.last_name || null,
        phone: form.phone || null,
      }),
    onSuccess: onCreated,
  });
  const field = (name: keyof typeof form, label: string, type = 'text') => (
    <TextField
      label={label}
      type={type}
      required={name === 'email'}
      value={form[name]}
      onChange={(event) => {
        setForm({ ...form, [name]: event.target.value });
      }}
    />
  );
  return (
    <Section title={t('contacts.new')}>
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        {field('email', t('contacts.email'), 'email')}
        {field('phone', t('contacts.phone'))}
        {field('first_name', t('contacts.firstName'))}
        {field('last_name', t('contacts.lastName'))}
        <div className="md:col-span-2">
          <ErrorAlert error={create.error} />
        </div>
        <div>
          <Button type="submit" disabled={create.isPending}>
            {t('common.create')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

export function ContactsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [listId, setListId] = useState('');
  const [creating, setCreating] = useState(false);
  const lists = useLists();
  const key = useWorkspaceKey('contacts', q, listId);
  const contacts = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (q) params.set('q', q);
      if (listId) params.set('list_id', listId);
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<Contact>>('GET', `/v1/contacts?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = contacts.data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <>
      <PageHeader
        title={t('contacts.title')}
        intro={t('contacts.intro')}
        actions={
          can('contacts.write') && (
            <Button
              onClick={() => {
                setCreating(!creating);
              }}
            >
              {creating ? t('common.cancel') : t('contacts.new')}
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-4">
        {creating && (
          <NewContactForm
            onCreated={(contact) => {
              void navigate({ to: '/contacts/$contactId', params: { contactId: contact.id } });
            }}
          />
        )}
        <Section>
          <form
            className="mb-4 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              setQ(search.trim());
            }}
          >
            <TextField
              label={t('contacts.search')}
              placeholder={t('contacts.searchPlaceholder')}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
            <SelectField
              label={t('contacts.filterList')}
              value={listId}
              onChange={(event) => {
                setListId(event.target.value);
              }}
            >
              <option value="">{t('contacts.allContacts')}</option>
              {(lists.data?.data ?? []).map((list) => (
                <option key={list.id} value={list.id}>
                  {list.name}
                </option>
              ))}
            </SelectField>
            <Button type="submit" variant="secondary">
              {t('contacts.searchButton')}
            </Button>
          </form>
          <ErrorAlert error={contacts.error} />
          <Table
            head={[t('contacts.email'), t('contacts.name'), t('contacts.createdAt')]}
            empty={contacts.isSuccess && rows.length === 0 && <Empty>{t('contacts.empty')}</Empty>}
          >
            {rows.map((contact) => (
              <tr key={contact.id}>
                <Cell>
                  <Link
                    to="/contacts/$contactId"
                    params={{ contactId: contact.id }}
                    className="font-medium text-brand-700 hover:underline"
                  >
                    {contact.email}
                  </Link>
                </Cell>
                <Cell>{fullName(contact) || '—'}</Cell>
                <Cell>{formatDateTime(contact.created_at)}</Cell>
              </tr>
            ))}
          </Table>
          {contacts.hasNextPage && (
            <div className="mt-4">
              <Button
                variant="secondary"
                disabled={contacts.isFetchingNextPage}
                onClick={() => void contacts.fetchNextPage()}
              >
                {t('common.loadMore')}
              </Button>
            </div>
          )}
        </Section>
      </div>
    </>
  );
}

type Tracking = 'default' | 'yes' | 'no';
const toTracking = (value: boolean | null): Tracking => (value === null ? 'default' : value ? 'yes' : 'no');
const fromTracking = (value: Tracking): boolean | null => (value === 'default' ? null : value === 'yes');

function customToInput(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function ContactForm({ contact, fields }: { contact: Contact; fields: CustomField[] }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('contact', contact.id);
  const [form, setForm] = useState({
    email: contact.email,
    first_name: contact.first_name ?? '',
    last_name: contact.last_name ?? '',
    phone: contact.phone ?? '',
    external_id: contact.external_id ?? '',
    language: contact.language ?? '',
    timezone: contact.timezone ?? '',
    track_opens: toTracking(contact.tracking.opens),
    track_clicks: toTracking(contact.tracking.clicks),
  });
  const [custom, setCustom] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, customToInput(contact.custom[f.key])])),
  );
  const save = useMutation({
    mutationFn: () =>
      api.request<Contact>('PATCH', `/v1/contacts/${contact.id}`, {
        email: form.email,
        first_name: form.first_name || null,
        last_name: form.last_name || null,
        phone: form.phone || null,
        external_id: form.external_id || null,
        language: form.language || null,
        timezone: form.timezone || null,
        track_opens: fromTracking(form.track_opens),
        track_clicks: fromTracking(form.track_clicks),
        custom: Object.fromEntries(Object.entries(custom).map(([k, v]) => [k, v === '' ? null : v])),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(key, updated);
    },
  });
  const readOnly = !can('contacts.write');
  const text = (name: Exclude<keyof typeof form, 'track_opens' | 'track_clicks'>, label: string) => (
    <TextField
      label={label}
      disabled={readOnly}
      value={form[name]}
      onChange={(event) => {
        setForm({ ...form, [name]: event.target.value });
      }}
    />
  );
  const tracking = (name: 'track_opens' | 'track_clicks', label: string) => (
    <SelectField
      label={label}
      disabled={readOnly}
      value={form[name]}
      onChange={(event) => {
        setForm({ ...form, [name]: event.target.value as Tracking });
      }}
    >
      <option value="default">{t('contacts.trackingDefault')}</option>
      <option value="yes">{t('contacts.trackingYes')}</option>
      <option value="no">{t('contacts.trackingNo')}</option>
    </SelectField>
  );
  return (
    <Section title={t('contacts.data')}>
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {text('email', t('contacts.email'))}
        {text('phone', t('contacts.phone'))}
        {text('first_name', t('contacts.firstName'))}
        {text('last_name', t('contacts.lastName'))}
        {text('external_id', t('contacts.externalId'))}
        {text('language', t('contacts.language'))}
        {text('timezone', t('contacts.timezone'))}
        <div />
        {tracking('track_opens', t('contacts.trackOpens'))}
        {tracking('track_clicks', t('contacts.trackClicks'))}
        {fields.map((f) => (
          <TextField
            key={f.key}
            label={`${f.label} (${t(`fields.types.${f.type}`)})`}
            disabled={readOnly}
            value={custom[f.key] ?? ''}
            onChange={(event) => {
              setCustom({ ...custom, [f.key]: event.target.value });
            }}
          />
        ))}
        <p className="text-xs text-slate-500 md:col-span-2">
          {contact.tracking.consent_at
            ? t('contacts.consentAt', {
                date: formatDateTime(contact.tracking.consent_at),
                source: contact.tracking.consent_source ?? '—',
              })
            : t('contacts.trackingHint')}
        </p>
        <div className="md:col-span-2">
          <ErrorAlert error={save.error} />
          {save.isSuccess && <p className="text-sm text-green-700">{t('common.saved')}</p>}
        </div>
        {!readOnly && (
          <div>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </div>
        )}
      </form>
    </Section>
  );
}

function Subscriptions({ contact }: { contact: Contact }) {
  const { t } = useTranslation();
  const items = contact.subscriptions ?? [];
  return (
    <Section title={t('contacts.subscriptions')}>
      {items.length === 0 ? (
        <Empty>{t('contacts.noSubscriptions')}</Empty>
      ) : (
        <ul className="flex flex-col gap-2 text-sm">
          {items.map((s) => (
            <li key={s.list_id} className="flex items-center justify-between gap-2">
              <Link to="/lists/$listId" params={{ listId: s.list_id }} className="text-brand-700 hover:underline">
                {s.list_name}
              </Link>
              <Badge tone={s.status === 'active' ? 'success' : s.status === 'pending' ? 'warning' : 'neutral'}>
                {t(`subscriptionStatus.${s.status}`)}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function SubscribeForm({ contactId }: { contactId: string }) {
  const { t } = useTranslation();
  const lists = useLists();
  const queryClient = useQueryClient();
  const timelineKey = useWorkspaceKey('timeline', contactId);
  const contactKey = useWorkspaceKey('contact', contactId);
  const [listId, setListId] = useState('');
  const [resubscribe, setResubscribe] = useState(false);
  const [skipConfirmation, setSkipConfirmation] = useState(false);
  const subscribe = useMutation({
    mutationFn: () =>
      api.request<{ status: string }>('POST', `/v1/lists/${listId}/subscriptions`, {
        contact_id: contactId,
        resubscribe,
        ...(skipConfirmation ? { require_confirmation: false } : {}),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: timelineKey });
      await queryClient.invalidateQueries({ queryKey: contactKey });
    },
  });
  return (
    <Section title={t('contacts.addToList')}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          subscribe.mutate();
        }}
      >
        <SelectField
          label={t('contacts.list')}
          required
          value={listId}
          onChange={(event) => {
            setListId(event.target.value);
          }}
        >
          <option value="">—</option>
          {(lists.data?.data ?? []).map((list) => (
            <option key={list.id} value={list.id}>
              {list.name}
              {list.double_opt_in ? ` · ${t('lists.doubleOptIn')}` : ''}
            </option>
          ))}
        </SelectField>
        <Checkbox
          label={t('contacts.resubscribe')}
          hint={t('contacts.resubscribeHint')}
          checked={resubscribe}
          onChange={setResubscribe}
        />
        <Checkbox
          label={t('contacts.skipConfirmation')}
          hint={t('contacts.skipConfirmationHint')}
          checked={skipConfirmation}
          onChange={setSkipConfirmation}
        />
        <ErrorAlert error={subscribe.error} />
        {subscribe.data && (
          <p className="text-sm text-green-700">
            {t('contacts.subscribed', { status: t(`subscriptionStatus.${subscribe.data.status}`) })}
          </p>
        )}
        <div>
          <Button type="submit" disabled={subscribe.isPending || listId === ''}>
            {t('contacts.subscribe')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function describeEvent(event: ContactEvent): string {
  if (!event.data) return '';
  return Object.entries(event.data)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

function Timeline({ contactId }: { contactId: string }) {
  const { t } = useTranslation();
  const key = useWorkspaceKey('timeline', contactId);
  const timeline = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.request<Page<ContactEvent>>(
        'GET',
        `/v1/contacts/${contactId}/timeline?limit=50${pageParam ? `&cursor=${pageParam}` : ''}`,
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
  const events = timeline.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <Section title={t('contacts.timeline')}>
      <ErrorAlert error={timeline.error} />
      {timeline.isSuccess && events.length === 0 && <Empty>{t('contacts.noEvents')}</Empty>}
      <ol className="flex flex-col gap-3">
        {events.map((event) => (
          <li key={event.id} className="border-l-2 border-brand-200 pl-3 text-sm">
            <p className="font-medium">{t(`events.${event.kind}`, { defaultValue: event.kind })}</p>
            <p className="break-all text-xs text-slate-500">
              {formatDateTime(event.occurred_at)} {describeEvent(event) && `· ${describeEvent(event)}`}
            </p>
          </li>
        ))}
      </ol>
      {timeline.hasNextPage && (
        <Button className="mt-3" variant="secondary" onClick={() => void timeline.fetchNextPage()}>
          {t('common.loadMore')}
        </Button>
      )}
    </Section>
  );
}

export function ContactDetailPage() {
  const { t } = useTranslation();
  const { contactId = '' } = useParams({ strict: false });
  const { can } = useConsole();
  const navigate = useNavigate();
  const key = useWorkspaceKey('contact', contactId);
  const contact = useQuery({ queryKey: key, queryFn: () => api.request<Contact>('GET', `/v1/contacts/${contactId}`) });
  const fields = useFields();
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/contacts/${contactId}`),
    onSuccess: () => navigate({ to: '/contacts' }),
  });
  const exportData = useMutation({
    mutationFn: () => api.download(`/v1/contacts/${contactId}/export`, `contato-${contactId}.json`),
  });

  if (!contact.data || !fields.data) return <ErrorAlert error={contact.error ?? fields.error} />;
  const data = contact.data;
  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {data.email} {fullName(data) && <Badge>{fullName(data)}</Badge>}
          </span>
        }
        actions={
          <>
            <Link to="/contacts">
              <Button variant="secondary">{t('common.back')}</Button>
            </Link>
            <Button
              variant="secondary"
              disabled={exportData.isPending}
              onClick={() => {
                exportData.mutate();
              }}
            >
              {t('contacts.export')}
            </Button>
            {can('contacts.write') && (
              <ConfirmButton
                label={t('contacts.delete')}
                confirmLabel={t('contacts.deleteConfirm')}
                busy={remove.isPending}
                onConfirm={() => {
                  remove.mutate();
                }}
              />
            )}
          </>
        }
      />
      <ErrorAlert error={remove.error ?? exportData.error} />
      <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
        <div className="flex flex-col gap-4">
          <ContactForm key={data.updated_at} contact={data} fields={fields.data.data} />
          <Subscriptions contact={data} />
          {can('lists.write') && <SubscribeForm contactId={data.id} />}
        </div>
        <Timeline contactId={data.id} />
      </div>
    </>
  );
}
