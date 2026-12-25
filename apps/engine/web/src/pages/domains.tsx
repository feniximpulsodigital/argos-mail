import { Alert, Badge, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import type { CloudflareResult } from '../ecosystem-api.ts';
import type { DomainStatus, SendingDomain } from '../sending-api.ts';

const STATUS_TONE: Record<DomainStatus, 'success' | 'warning' | 'error'> = {
  verified: 'success',
  pending: 'warning',
  failed: 'error',
};

const KNOWN_STEPS = new Set(['cloudflare', 'registrobr', 'godaddy', 'hostinger', 'hostgator', 'locaweb', 'kinghost']);

export function useDomains() {
  return useQuery({
    queryKey: ['sending-domains'],
    queryFn: () => api.request<{ data: SendingDomain[] }>('GET', '/v1/sending-domains'),
  });
}

function CopyButton({ value }: { value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="secondary"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => {
            setCopied(false);
          }, 1500);
        });
      }}
    >
      {copied ? t('domains.copied') : t('domains.copy')}
    </Button>
  );
}

const OUTCOME_TONE: Record<CloudflareResult['outcome'], 'success' | 'info' | 'warning' | 'error'> = {
  created: 'success',
  exists: 'info',
  skipped: 'info',
  conflict: 'warning',
  error: 'error',
};

/** Cria os registros direto na Cloudflare com um token informado na hora (não é guardado). */
function CloudflareSetup({ domain, onDone }: { domain: SendingDomain; onDone: () => void }) {
  const { t } = useTranslation();
  const [token, setToken] = useState('');
  const setup = useMutation({
    mutationFn: () =>
      api.request<{ results: CloudflareResult[] }>('POST', `/v1/sending-domains/${domain.id}/cloudflare-setups`, {
        api_token: token.trim(),
      }),
    onSuccess: () => {
      setToken('');
      onDone();
    },
  });
  return (
    <div className="rounded border border-slate-200 p-3">
      <h3 className="mb-1 font-semibold">{t('cloudflare.title')}</h3>
      <p className="mb-2 text-slate-600">{t('cloudflare.intro')}</p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setup.mutate();
        }}
      >
        <TextField
          label={t('cloudflare.token')}
          type="password"
          autoComplete="off"
          required
          minLength={20}
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
          }}
        />
        <Button type="submit" variant="secondary" disabled={setup.isPending}>
          {t('cloudflare.submit')}
        </Button>
      </form>
      <ErrorAlert error={setup.error} />
      {setup.data && (
        <ul className="mt-2 flex flex-col gap-1">
          {setup.data.results.map((result) => (
            <li key={`${result.type}-${result.name}-${result.purpose}`} className="flex flex-wrap items-center gap-2">
              <Badge tone={OUTCOME_TONE[result.outcome]}>{t(`cloudflare.outcomes.${result.outcome}`)}</Badge>
              <code className="text-xs">
                {result.type} {result.name}
              </code>
              {result.detail && <span className="text-xs text-slate-500">{result.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DomainCard({ domain, canWrite }: { domain: SendingDomain; canWrite: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['sending-domains'] });
  const [technician, setTechnician] = useState('');
  const check = useMutation({
    mutationFn: () => api.request('POST', `/v1/sending-domains/${domain.id}/verifications`),
    onSuccess: refresh,
  });
  const instructions = useMutation({
    mutationFn: () => api.request('POST', `/v1/sending-domains/${domain.id}/dns-instructions`, { email: technician }),
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/sending-domains/${domain.id}`),
    onSuccess: refresh,
  });
  const providerId = domain.dns?.provider_id ?? null;
  const steps = t(`domains.steps.${providerId && KNOWN_STEPS.has(providerId) ? providerId : 'generic'}`, {
    returnObjects: true,
  }) as unknown as string[];
  return (
    <Section
      title={
        <span className="flex items-center gap-2">
          <span className="font-mono">{domain.domain}</span>
          <Badge tone={STATUS_TONE[domain.status]}>{t(`domains.status.${domain.status}`)}</Badge>
        </span>
      }
      actions={
        canWrite && (
          <ConfirmButton
            label={t('domains.remove')}
            busy={remove.isPending}
            onConfirm={() => {
              remove.mutate();
            }}
          />
        )
      }
    >
      <ErrorAlert error={check.error ?? remove.error ?? instructions.error} />
      <div className="flex flex-col gap-4 text-sm">
        {domain.status === 'verified' ? (
          <Alert tone="success">
            {t('domains.verifiedAt', { time: formatDateTime(domain.verified_at) })}{' '}
            <Link to="/senders" className="font-medium underline">
              {t('domains.goSenders')}
            </Link>
          </Alert>
        ) : null}

        <div>
          {domain.dns?.provider ? (
            <p>{t('domains.provider', { name: domain.dns.provider })}</p>
          ) : domain.dns?.provider_hint ? (
            <p>{t('domains.providerUnknown', { name: domain.dns.provider_hint })}</p>
          ) : (
            <p className="text-slate-500">{t('domains.providerNone')}</p>
          )}
          {domain.dns && (
            <details className="mt-2 text-slate-600">
              <summary className="cursor-pointer">{t('domains.currentDns')}</summary>
              <ul className="mt-1 list-disc pl-5">
                <li>{t('domains.currentMx', { value: domain.dns.mx.join(', ') || t('domains.none') })}</li>
                <li>{t('domains.currentSpf', { value: domain.dns.spf ?? t('domains.none') })}</li>
                {domain.dns.dmarc && <li>{t('domains.currentDmarc', { value: domain.dns.dmarc })}</li>}
              </ul>
            </details>
          )}
        </div>

        <div>
          <h3 className="mb-1 font-semibold">{t('domains.step2')}</h3>
          <p className="mb-2 text-slate-600">{t('domains.step2Intro', { mailFrom: domain.mail_from_domain })}</p>
          <Table head={['', t('domains.type'), t('domains.name'), t('domains.value'), '']}>
            {domain.records.map((record) => (
              <tr key={`${record.type}-${record.name}-${record.value}`}>
                <Cell className="text-xs text-slate-500">{t(`domains.purpose.${record.purpose}`)}</Cell>
                <Cell>
                  <code>{record.type}</code>
                </Cell>
                <Cell>
                  <div className="flex items-center gap-2">
                    <code className="break-all text-xs">{record.name}</code>
                    <CopyButton value={record.name} />
                  </div>
                </Cell>
                <Cell>
                  <div className="flex items-center gap-2">
                    <code className="break-all text-xs">
                      {record.priority !== undefined ? `${String(record.priority)} ` : ''}
                      {record.value}
                    </code>
                    <CopyButton value={record.value} />
                  </div>
                </Cell>
                <Cell />
              </tr>
            ))}
          </Table>
          <details className="mt-3">
            <summary className="cursor-pointer font-medium">
              {t('domains.howTo', { name: domain.dns?.provider ?? domain.dns?.provider_hint ?? 'DNS' })}
            </summary>
            <ol className="mt-2 list-decimal pl-5 text-slate-700">
              {steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </details>
        </div>

        {domain.status !== 'verified' && (
          <div>
            <h3 className="mb-1 font-semibold">{t('domains.step3')}</h3>
            <p className="mb-2 text-slate-600">{t('domains.step3Intro')}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                disabled={check.isPending}
                onClick={() => {
                  check.mutate();
                }}
              >
                {t('domains.checkNow')}
              </Button>
              {domain.last_checked_at && (
                <span className="text-xs text-slate-500">
                  {t('domains.lastCheck', { time: formatDateTime(domain.last_checked_at) })}
                </span>
              )}
            </div>
          </div>
        )}

        {canWrite && domain.status !== 'verified' && providerId === 'cloudflare' && (
          <CloudflareSetup
            domain={domain}
            onDone={() => {
              void refresh();
            }}
          />
        )}

        {canWrite && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              instructions.mutate();
            }}
          >
            <TextField
              label={t('domains.technicianEmail')}
              type="email"
              required
              value={technician}
              onChange={(event) => {
                setTechnician(event.target.value);
              }}
            />
            <Button type="submit" variant="secondary" disabled={instructions.isPending}>
              {t('domains.sendInstructions')}
            </Button>
            {instructions.isSuccess && (
              <span className="text-sm text-emerald-700">{t('domains.instructionsSent', { email: technician })}</span>
            )}
          </form>
        )}
      </div>
    </Section>
  );
}

export function DomainsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const domains = useDomains();
  const [domain, setDomain] = useState('');
  const create = useMutation({
    mutationFn: () => api.request<SendingDomain>('POST', '/v1/sending-domains', { domain }),
    onSuccess: async () => {
      setDomain('');
      await queryClient.invalidateQueries({ queryKey: ['sending-domains'] });
    },
  });
  const canWrite = can('settings.write');
  const rows = domains.data?.data ?? [];
  return (
    <>
      <PageHeader title={t('domains.title')} intro={t('domains.intro')} />
      <div className="flex flex-col gap-4">
        {canWrite && (
          <Section title={t('domains.step1')}>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                create.mutate();
              }}
            >
              <TextField
                label={t('domains.domain')}
                hint={t('domains.step1Hint')}
                placeholder="suaempresa.com.br"
                required
                value={domain}
                onChange={(event) => {
                  setDomain(event.target.value);
                }}
              />
              <Button type="submit" disabled={create.isPending}>
                {t('domains.add')}
              </Button>
            </form>
            <div className="mt-3">
              <ErrorAlert error={create.error} />
            </div>
          </Section>
        )}
        <ErrorAlert error={domains.error} />
        {domains.isSuccess && rows.length === 0 && <Empty>{t('domains.empty')}</Empty>}
        {rows.map((row) => (
          <DomainCard key={row.id} domain={row} canWrite={canWrite} />
        ))}
      </div>
    </>
  );
}
