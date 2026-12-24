import { Badge, Button, SelectField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type BillingOverview, type Plan, type PlanChangeSimulation, type TenantDetail } from '../api.ts';
import { ActionWithReason, ErrorAlert, Section } from '../components.tsx';
import { formatBRL, formatDate, formatDateTime } from '../format.ts';

function PlanChange({ tenant, onDone }: { tenant: TenantDetail; onDone: () => void }) {
  const { t } = useTranslation();
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.request<{ data: Plan[] }>('GET', '/api/plans') });
  const [planId, setPlanId] = useState(tenant.plan_id);
  const [cycle, setCycle] = useState(tenant.billing_cycle);
  const simulate = useMutation({
    mutationFn: () =>
      api.request<PlanChangeSimulation>('POST', `/api/tenants/${tenant.id}/plan-change-simulations`, {
        plan_id: planId,
        billing_cycle: cycle,
      }),
  });
  const apply = useMutation({
    mutationFn: (reason: string) =>
      api.request<PlanChangeSimulation>('POST', `/api/tenants/${tenant.id}/plan-changes`, {
        plan_id: planId,
        billing_cycle: cycle,
        reason,
      }),
    onSuccess: onDone,
  });
  const sim = simulate.data;

  return (
    <div className="mt-4 flex flex-col gap-3 border-t border-slate-200 pt-4">
      <p className="font-medium">{t('billingPanel.changePlan')}</p>
      <div className="grid gap-3 md:grid-cols-2">
        <SelectField
          label={t('billingPanel.newPlan')}
          value={planId}
          onChange={(event) => {
            setPlanId(event.target.value);
            simulate.reset();
          }}
        >
          {plans.data?.data.map((plan) => (
            <option key={plan.id} value={plan.id}>
              {plan.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label={t('tenantForm.cycle')}
          value={cycle}
          onChange={(event) => {
            setCycle(event.target.value as 'monthly' | 'yearly');
            simulate.reset();
          }}
        >
          <option value="monthly">{t('tenantForm.monthly')}</option>
          <option value="yearly">{t('tenantForm.yearly')}</option>
        </SelectField>
      </div>
      <div>
        <Button
          variant="secondary"
          disabled={simulate.isPending}
          onClick={() => {
            simulate.mutate();
          }}
        >
          {t('billingPanel.simulate')}
        </Button>
      </div>
      {sim && (
        <div className="flex flex-col gap-2 rounded-md bg-slate-50 p-3 text-sm" data-testid="plan-simulation">
          <p>
            {t(`billingPanel.outcome.${sim.outcome}`, {
              value: formatBRL(sim.amount_cents),
              date: formatDate(sim.charge_due_date),
            })}
          </p>
          <p className="text-slate-600">{t('billingPanel.newValue', { value: formatBRL(sim.to_plan.value_cents) })}</p>
          {sim.remaining_days !== null && sim.cycle_days !== null && (
            <p className="text-xs text-slate-500">
              {t('billingPanel.remaining', { remaining: sim.remaining_days, total: sim.cycle_days })}
            </p>
          )}
          {sim.blockers.length > 0 ? (
            <div className="text-red-700">
              <p>{t('billingPanel.blockers')}</p>
              <ul className="list-disc pl-5">
                {sim.blockers.map((b) => (
                  <li key={b.resource}>
                    {t('billingPanel.blocker', {
                      resource: t(`billingPanel.resource.${b.resource}`),
                      current: b.current,
                      limit: b.limit,
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <ActionWithReason
              label={t('billingPanel.apply')}
              variant="primary"
              busy={apply.isPending}
              onConfirm={(reason) => {
                apply.mutate(reason);
              }}
            />
          )}
        </div>
      )}
      <ErrorAlert error={simulate.error ?? apply.error} />
    </div>
  );
}

/** Bloco de cobrança do cliente: assinatura, cobranças, notas, prazo extra e troca de plano. */
export function TenantBilling({ tenant }: { tenant: TenantDetail }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [graceDate, setGraceDate] = useState('');
  const overview = useQuery({
    queryKey: ['tenant', tenant.id, 'billing'],
    queryFn: () => api.request<BillingOverview>('GET', `/api/tenants/${tenant.id}/billing-overview`),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['tenant', tenant.id] });
  const createSubscription = useMutation({
    mutationFn: () => api.request('POST', `/api/tenants/${tenant.id}/subscription`),
    onSuccess: refresh,
  });
  const grace = useMutation({
    mutationFn: ({ until, reason }: { until: string | null; reason: string }) =>
      api.request('PUT', `/api/tenants/${tenant.id}/grace`, { until, reason }),
    onSuccess: refresh,
  });

  const data = overview.data;
  if (!data) return <ErrorAlert error={overview.error} />;
  const canChangePlan = tenant.status === 'active' || tenant.status === 'provisioning';

  return (
    <Section title={t('billingPanel.subscription')}>
      <ErrorAlert error={createSubscription.error ?? grace.error} />
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-slate-500">{t('billingPanel.cycleValue')}</dt>
        <dd>
          {formatBRL(data.cycle_value_cents)} ·{' '}
          {t(tenant.billing_cycle === 'monthly' ? 'tenantForm.monthly' : 'tenantForm.yearly')}
        </dd>
        <dt className="text-slate-500">{t('billingPanel.subscription')}</dt>
        <dd>
          {data.subscription ? (
            <>
              <code>{data.subscription.asaas_subscription_id}</code> · {formatBRL(data.subscription.value_cents)} ·{' '}
              {t('billingPanel.invoiceSettings')}{' '}
              <Badge tone={data.subscription.invoice_settings_configured ? 'success' : 'warning'}>
                {data.subscription.invoice_settings_configured
                  ? t('billingPanel.configured')
                  : t('billingPanel.notConfigured')}
              </Badge>
            </>
          ) : (
            <span className="text-slate-500">{t('billingPanel.noSubscription')}</span>
          )}
        </dd>
        {data.pending_adjustment_cents !== 0 && (
          <>
            <dt className="text-slate-500">{t('billingPanel.adjustment')}</dt>
            <dd>
              {data.pending_adjustment_cents > 0
                ? t('billingPanel.credit', { value: formatBRL(data.pending_adjustment_cents) })
                : t('billingPanel.debit', { value: formatBRL(-data.pending_adjustment_cents) })}
            </dd>
          </>
        )}
        {data.suspended_at && data.suspension_cause && (
          <>
            <dt className="text-slate-500">{t('billingPanel.suspension')}</dt>
            <dd>
              {t('billingPanel.suspendedSince', {
                date: formatDateTime(data.suspended_at),
                cause: t(`billingPanel.cause.${data.suspension_cause}`),
              })}
            </dd>
          </>
        )}
        <dt className="text-slate-500">{t('billingPanel.grace')}</dt>
        <dd>
          {data.grace_until
            ? t('billingPanel.graceUntil', { date: formatDate(data.grace_until) })
            : t('billingPanel.graceNone')}
        </dd>
      </dl>

      <div className="mt-3 flex flex-wrap items-end gap-2">
        {!data.subscription && tenant.billing.mode !== 'courtesy' && tenant.status !== 'canceled' && (
          <Button
            disabled={createSubscription.isPending}
            onClick={() => {
              createSubscription.mutate();
            }}
          >
            {t('billingPanel.createSubscription')}
          </Button>
        )}
        {tenant.billing.mode !== 'courtesy' && (
          <>
            <TextField
              label={t('billingPanel.graceDate')}
              type="date"
              value={graceDate}
              onChange={(event) => {
                setGraceDate(event.target.value);
              }}
            />
            {graceDate && (
              <ActionWithReason
                label={t('billingPanel.grant')}
                busy={grace.isPending}
                onConfirm={(reason) => {
                  grace.mutate({ until: graceDate, reason });
                }}
              />
            )}
            {data.grace_until && (
              <ActionWithReason
                label={t('billingPanel.removeGrace')}
                busy={grace.isPending}
                onConfirm={(reason) => {
                  grace.mutate({ until: null, reason });
                }}
              />
            )}
          </>
        )}
      </div>

      {canChangePlan && <PlanChange tenant={tenant} onDone={() => void refresh()} />}

      <div className="mt-4 border-t border-slate-200 pt-4">
        <p className="mb-2 font-medium">{t('billingPanel.payments')}</p>
        {data.payments.length === 0 && <p className="text-sm text-slate-500">{t('billingPanel.noPayments')}</p>}
        <ul className="flex flex-col gap-2 text-sm">
          {data.payments.map((payment) => (
            <li key={payment.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <Badge>{t(`billingPanel.kind.${payment.kind}`)}</Badge> {formatBRL(payment.value_cents)} ·{' '}
                {payment.paid_on
                  ? t('billingPanel.paidOn', { date: formatDate(payment.paid_on) })
                  : t('billingPanel.due', { date: formatDate(payment.due_date) })}
              </span>
              <span className="flex items-center gap-2">
                <Badge
                  tone={
                    payment.deleted
                      ? 'neutral'
                      : payment.paid_on
                        ? 'success'
                        : payment.status === 'OVERDUE'
                          ? 'error'
                          : 'warning'
                  }
                >
                  {payment.deleted ? 'DELETED' : payment.status}
                </Badge>
                {payment.invoice_url && !payment.deleted && (
                  <a href={payment.invoice_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                    {t('billingPanel.open')}
                  </a>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-4 border-t border-slate-200 pt-4">
        <p className="mb-2 font-medium">{t('billingPanel.invoices')}</p>
        {data.invoices.length === 0 && <p className="text-sm text-slate-500">{t('billingPanel.noInvoices')}</p>}
        <ul className="flex flex-col gap-2 text-sm">
          {data.invoices.map((invoice) => (
            <li key={invoice.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {invoice.number ?? invoice.asaas_invoice_id}
                {invoice.value_cents !== null && ` · ${formatBRL(invoice.value_cents)}`}
                {invoice.status_description && <span className="text-red-700"> · {invoice.status_description}</span>}
              </span>
              <span className="flex items-center gap-2">
                <Badge
                  tone={invoice.status === 'AUTHORIZED' ? 'success' : invoice.status === 'ERROR' ? 'error' : 'neutral'}
                >
                  {invoice.status}
                </Badge>
                {invoice.pdf_url && (
                  <a href={invoice.pdf_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                    {t('billingPanel.pdf')}
                  </a>
                )}
                {invoice.xml_url && (
                  <a href={invoice.xml_url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                    {t('billingPanel.xml')}
                  </a>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}
