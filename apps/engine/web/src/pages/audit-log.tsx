import { Badge, Button } from '@argos/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type AuditEntry, type Page } from '../api.ts';
import { Cell, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';

export function AuditLogPage() {
  const { t } = useTranslation();
  const { isOwner, workspace } = useConsole();
  const [scope, setScope] = useState<'workspace' | 'account'>('workspace');
  const key = useWorkspaceKey('audit', scope);
  const log = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const base = scope === 'account' ? '/console-api/audit-log' : '/v1/audit-log';
      return api.request<Page<AuditEntry>>('GET', `${base}?limit=50${pageParam ? `&cursor=${pageParam}` : ''}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = log.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <>
      <PageHeader
        title={t('audit.title')}
        intro={t('audit.intro')}
        actions={
          isOwner && (
            <div className="flex gap-2">
              <Button
                variant={scope === 'workspace' ? 'primary' : 'secondary'}
                onClick={() => {
                  setScope('workspace');
                }}
              >
                {t('audit.scopeWorkspace', { name: workspace?.name ?? '' })}
              </Button>
              <Button
                variant={scope === 'account' ? 'primary' : 'secondary'}
                onClick={() => {
                  setScope('account');
                }}
              >
                {t('audit.scopeAccount')}
              </Button>
            </div>
          )
        }
      />
      <Section>
        <ErrorAlert error={log.error} />
        <Table
          head={[t('audit.when'), t('audit.actor'), t('audit.action'), t('audit.target'), t('audit.ip')]}
          empty={log.isSuccess && rows.length === 0 && <Empty>{t('audit.empty')}</Empty>}
        >
          {rows.map((entry) => (
            <tr key={entry.id} className={entry.allowed ? '' : 'bg-red-50'}>
              <Cell className="whitespace-nowrap text-xs">{formatDateTime(entry.created_at)}</Cell>
              <Cell>
                {entry.actor}
                {entry.impersonator && (
                  <span className="block text-xs text-amber-700">
                    {t('audit.impersonatedBy', { name: entry.impersonator })}
                  </span>
                )}
              </Cell>
              <Cell>
                <code className="text-xs">{entry.action}</code>
                {!entry.allowed && (
                  <span className="ml-2">
                    <Badge tone="error">{t('audit.denied')}</Badge>
                  </span>
                )}
                {entry.details && Object.keys(entry.details).length > 0 && (
                  <span className="block max-w-md break-all text-xs text-slate-500">
                    {JSON.stringify(entry.details)}
                  </span>
                )}
              </Cell>
              <Cell className="text-xs">
                {entry.target_type ? `${entry.target_type} ${entry.target_id?.slice(0, 8) ?? ''}` : '—'}
              </Cell>
              <Cell className="text-xs">{entry.ip ?? '—'}</Cell>
            </tr>
          ))}
        </Table>
        {log.hasNextPage && (
          <Button className="mt-3" variant="secondary" onClick={() => void log.fetchNextPage()}>
            {t('common.loadMore')}
          </Button>
        )}
      </Section>
    </>
  );
}
