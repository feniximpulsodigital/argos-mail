/** Segmentos: lista, construtor com contagem ao vivo e contatos do segmento. */
import { Alert, Badge, Button, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Contact, type Page } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import { EMPTY_GROUP, type ConditionNode, type Segment, type SegmentPreview } from '../intelligence-api.ts';
import { ConditionBuilder } from './conditions.tsx';

export function useSegments() {
  const key = useWorkspaceKey('segments');
  return useQuery({ queryKey: key, queryFn: () => api.request<{ data: Segment[] }>('GET', '/v1/segments') });
}

/** Valor que só muda depois de uma pausa (a contagem ao vivo não dispara a cada tecla). */
export function useDebounced<T>(value: T, ms = 500): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setCurrent(value);
    }, ms);
    return () => {
      clearTimeout(timer);
    };
  }, [value, ms]);
  return current;
}

export function SegmentsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const segments = useSegments();
  const rows = segments.data?.data ?? [];
  return (
    <>
      <PageHeader
        title={t('segments.title')}
        intro={t('segments.intro')}
        actions={
          can('contacts.write') && (
            <Link to="/segments/$segmentId" params={{ segmentId: 'new' }}>
              <Button>{t('segments.new')}</Button>
            </Link>
          )
        }
      />
      <Section>
        <ErrorAlert error={segments.error} />
        <Table
          head={[t('segments.name'), t('segments.contacts'), t('segments.status'), t('segments.computedAt')]}
          empty={segments.isSuccess && rows.length === 0 ? <Empty>{t('segments.empty')}</Empty> : undefined}
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-slate-100">
              <Cell>
                <Link
                  to="/segments/$segmentId"
                  params={{ segmentId: row.id }}
                  className="font-medium text-brand-700 hover:underline"
                >
                  {row.name}
                </Link>
              </Cell>
              <Cell>{row.contacts_count.toLocaleString('pt-BR')}</Cell>
              <Cell>
                <Badge tone={row.status === 'ready' ? 'success' : 'warning'}>
                  {t(`segments.statuses.${row.status}`)}
                </Badge>
              </Cell>
              <Cell>{row.computed_at ? formatDateTime(row.computed_at) : '—'}</Cell>
            </tr>
          ))}
        </Table>
      </Section>
    </>
  );
}

function LivePreview({ definition }: { definition: ConditionNode }) {
  const { t } = useTranslation();
  const debounced = useDebounced(definition);
  const key = useWorkspaceKey('segment-preview', debounced);
  const preview = useQuery({
    queryKey: key,
    queryFn: () => api.request<SegmentPreview>('POST', '/v1/segment-previews', { definition: debounced }),
  });
  return (
    <div className="flex flex-col gap-2">
      <ErrorAlert error={preview.error} />
      {preview.data && (
        <>
          <p className="font-medium" data-testid="segment-live-count">
            {t('segments.liveCount', { count: preview.data.count })}
          </p>
          {preview.data.sample.length > 0 && (
            <p className="text-sm text-slate-600">
              {t('segments.sample')}: {preview.data.sample.map((c) => c.email).join(', ')}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Members({ segmentId }: { segmentId: string }) {
  const { t } = useTranslation();
  const key = useWorkspaceKey('segment-members', segmentId);
  const members = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.request<Page<Contact & { added_at: string }>>(
        'GET',
        `/v1/segments/${segmentId}/members?limit=50${pageParam ? `&cursor=${pageParam}` : ''}`,
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = members.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <Section title={t('segments.members')}>
      <ErrorAlert error={members.error} />
      <Table head={['Email', t('segments.computedAt')]} empty={rows.length === 0 ? <Empty>—</Empty> : undefined}>
        {rows.map((row) => (
          <tr key={row.id} className="border-b border-slate-100">
            <Cell>
              <Link to="/contacts/$contactId" params={{ contactId: row.id }} className="text-brand-700 hover:underline">
                {row.email}
              </Link>
            </Cell>
            <Cell>{formatDateTime(row.added_at)}</Cell>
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

function SegmentForm({ segment }: { segment: Segment | undefined }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workspaceKey = useWorkspaceKey();
  const [name, setName] = useState(segment?.name ?? '');
  const [description, setDescription] = useState(segment?.description ?? '');
  const [definition, setDefinition] = useState<ConditionNode>(segment?.definition ?? EMPTY_GROUP);
  const readOnly = !can('contacts.write');
  const save = useMutation({
    mutationFn: () => {
      const body = { name, description: description === '' ? null : description, definition };
      return segment
        ? api.request<Segment>('PATCH', `/v1/segments/${segment.id}`, body)
        : api.request<Segment>('POST', '/v1/segments', body);
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      if (!segment) await navigate({ to: '/segments/$segmentId', params: { segmentId: saved.id } });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/segments/${segment?.id ?? ''}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      await navigate({ to: '/segments' });
    },
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <Section>
        <div className="grid gap-3 md:grid-cols-2">
          <TextField
            label={t('segments.name')}
            required
            disabled={readOnly}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <TextField
            label={t('segments.description')}
            disabled={readOnly}
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
            }}
          />
        </div>
      </Section>
      <Section title={t('segments.definition')}>
        <div className="flex flex-col gap-4">
          <ConditionBuilder value={definition} onChange={setDefinition} disabled={readOnly} />
          <LivePreview definition={definition} />
          {segment?.relative_dates && <Alert tone="info">{t('segments.relative')}</Alert>}
        </div>
      </Section>
      <ErrorAlert error={save.error ?? remove.error} />
      {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
      {!readOnly && (
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            {t('segments.save')}
          </Button>
          {segment && (
            <ConfirmButton
              label={t('common.delete')}
              confirmLabel={t('common.confirmAction', { action: t('segments.deleteConfirm') })}
              onConfirm={() => {
                remove.mutate();
              }}
            />
          )}
        </div>
      )}
    </form>
  );
}

export function SegmentPage() {
  const { t } = useTranslation();
  const { segmentId = 'new' } = useParams({ strict: false });
  const isNew = segmentId === 'new';
  const key = useWorkspaceKey('segment', segmentId);
  const segment = useQuery({
    queryKey: key,
    enabled: !isNew,
    queryFn: () => api.request<Segment>('GET', `/v1/segments/${segmentId}`),
    refetchInterval: (query) => (query.state.data?.status === 'building' ? 2000 : false),
  });
  if (!isNew && !segment.data) return <ErrorAlert error={segment.error} />;
  return (
    <>
      <PageHeader
        title={isNew ? t('segments.new') : (segment.data?.name ?? '')}
        intro={
          segment.data
            ? `${t('segments.contacts')}: ${segment.data.contacts_count.toLocaleString('pt-BR')} · ${t(`segments.statuses.${segment.data.status}`)}`
            : t('segments.intro')
        }
      />
      <SegmentForm key={segment.data?.id ?? 'new'} segment={segment.data} />
      {segment.data && <Members segmentId={segment.data.id} />}
    </>
  );
}
