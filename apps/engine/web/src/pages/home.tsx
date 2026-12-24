import { Alert, Badge } from '@argos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api, type BillingSummary, type UsageOverview } from '../api.ts';
import { Cell, Empty, ErrorAlert, PageHeader, Section, Table, UsageBar } from '../components.tsx';
import { useConsole } from '../console-context.tsx';
import { formatBRL, formatDate } from '../format.ts';

const usageQuery = {
  queryKey: ['usage'],
  queryFn: () => api.request<UsageOverview>('GET', '/console-api/usage'),
};

function UsageSection({ usage }: { usage: UsageOverview }) {
  const { t } = useTranslation();
  const limits = usage.limits;
  return (
    <Section title={t('plan.usage')}>
      <div className="flex flex-col gap-4">
        <UsageBar label={t('plan.contacts')} used={usage.usage.contacts} limit={limits?.contacts ?? null} />
        <UsageBar
          label={t('plan.emailsMonth')}
          used={usage.usage.emails_this_month}
          limit={limits?.emails_per_month ?? null}
        />
        <UsageBar label={t('plan.workspaces')} used={usage.usage.workspaces} limit={limits?.workspaces ?? null} />
        <UsageBar label={t('plan.members')} used={usage.usage.members} limit={limits?.members ?? null} />
        {usage.overage_enabled && <p className="text-xs text-slate-500">{t('plan.overageEnabled')}</p>}
      </div>
    </Section>
  );
}

export function HomePage() {
  const { t } = useTranslation();
  const { session, can } = useConsole();
  const usage = useQuery(usageQuery);
  return (
    <>
      <PageHeader title={t('home.greeting', { name: session.user.name })} intro={t('home.intro')} />
      <div className="grid gap-4 lg:grid-cols-2">
        {usage.data ? <UsageSection usage={usage.data} /> : <ErrorAlert error={usage.error} />}
        <Section title={t('home.shortcuts')}>
          <ul className="flex flex-col gap-2 text-sm">
            {can('contacts.read') && (
              <li>
                <Link to="/contacts" className="text-brand-700 underline">
                  {t('home.goContacts')}
                </Link>
              </li>
            )}
            {can('contacts.write') && (
              <li>
                <Link to="/imports" className="text-brand-700 underline">
                  {t('home.goImport')}
                </Link>
              </li>
            )}
            {can('lists.read') && (
              <li>
                <Link to="/lists" className="text-brand-700 underline">
                  {t('home.goLists')}
                </Link>
              </li>
            )}
            {can('settings.write') && (
              <li>
                <Link to="/api-keys" className="text-brand-700 underline">
                  {t('home.goApiKeys')}
                </Link>
              </li>
            )}
          </ul>
        </Section>
      </div>
    </>
  );
}

const PAYMENT_TONES: Record<string, 'success' | 'warning' | 'error' | 'neutral'> = {
  RECEIVED: 'success',
  CONFIRMED: 'success',
  RECEIVED_IN_CASH: 'success',
  PENDING: 'warning',
  AWAITING_RISK_ANALYSIS: 'warning',
  OVERDUE: 'error',
};

function BillingSection() {
  const { t } = useTranslation();
  const billing = useQuery({
    queryKey: ['billing'],
    queryFn: () => api.request<{ available: boolean; summary: BillingSummary | null }>('GET', '/console-api/billing'),
  });
  if (billing.error) return <ErrorAlert error={billing.error} />;
  if (!billing.data) return null;
  const summary = billing.data.summary;
  if (!summary) return <Alert tone="info">{t('plan.billingUnavailable')}</Alert>;
  return (
    <Section title={t('plan.billing')}>
      <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-slate-500">{t('plan.value')}</dt>
        <dd>
          {summary.billing_mode === 'courtesy'
            ? t('plan.courtesy', { date: formatDate(summary.courtesy_ends_at) })
            : `${formatBRL(summary.cycle_value_cents)} / ${t(`plan.cycle.${summary.billing_cycle}`)}`}
        </dd>
        <dt className="text-slate-500">{t('plan.nextDue')}</dt>
        <dd>{formatDate(summary.next_due_date)}</dd>
      </dl>
      <h3 className="mb-2 text-sm font-semibold">{t('plan.payments')}</h3>
      <Table
        head={[t('plan.description'), t('plan.dueDate'), t('plan.amount'), t('plan.status'), '']}
        empty={summary.payments.length === 0 && <Empty>{t('plan.noPayments')}</Empty>}
      >
        {summary.payments.map((p, index) => (
          <tr key={index}>
            <Cell>{p.description}</Cell>
            <Cell>{formatDate(p.due_date)}</Cell>
            <Cell>{formatBRL(p.value_cents)}</Cell>
            <Cell>
              <Badge tone={PAYMENT_TONES[p.status] ?? 'neutral'}>
                {t(`plan.paymentStatus.${p.status}`, { defaultValue: p.status })}
              </Badge>
            </Cell>
            <Cell>
              {p.invoice_url && (
                <a href={p.invoice_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                  {t('plan.open')}
                </a>
              )}
            </Cell>
          </tr>
        ))}
      </Table>
      <h3 className="mb-2 mt-6 text-sm font-semibold">{t('plan.invoices')}</h3>
      <Table
        head={[t('plan.invoiceNumber'), t('plan.amount'), t('plan.status'), '']}
        empty={summary.invoices.length === 0 && <Empty>{t('plan.noInvoices')}</Empty>}
      >
        {summary.invoices.map((invoice, index) => (
          <tr key={index}>
            <Cell>{invoice.number ?? '—'}</Cell>
            <Cell>{formatBRL(invoice.value_cents)}</Cell>
            <Cell>{t(`plan.invoiceStatus.${invoice.status}`, { defaultValue: invoice.status })}</Cell>
            <Cell>
              {invoice.pdf_url && (
                <a href={invoice.pdf_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                  {t('plan.pdf')}
                </a>
              )}
            </Cell>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

export function PlanPage() {
  const { t } = useTranslation();
  const { isOwner } = useConsole();
  const usage = useQuery(usageQuery);
  return (
    <>
      <PageHeader
        title={t('plan.title')}
        intro={usage.data?.plan ? t('plan.current', { name: usage.data.plan.name }) : undefined}
      />
      <div className="flex flex-col gap-4">
        {usage.data ? <UsageSection usage={usage.data} /> : <ErrorAlert error={usage.error} />}
        {isOwner ? <BillingSection /> : <p className="text-sm text-slate-500">{t('plan.ownerOnly')}</p>}
        <p className="text-sm text-slate-500">{t('plan.changeHint')}</p>
      </div>
    </>
  );
}
