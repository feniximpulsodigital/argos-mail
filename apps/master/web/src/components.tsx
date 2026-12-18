import { Alert, ApiError, Badge, Button, TextAreaField, type AlertTone } from '@argos/ui';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Run, TenantStatus } from './api.ts';

export function PageHeader({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Section({ title, children, actions }: { title: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

const STATUS_TONES: Record<TenantStatus, AlertTone | 'neutral'> = {
  pending_payment: 'warning',
  provisioning: 'info',
  active: 'success',
  suspended: 'error',
  canceled: 'neutral',
  deleted: 'neutral',
};

export function TenantStatusBadge({ status }: { status: TenantStatus }) {
  const { t } = useTranslation();
  return <Badge tone={STATUS_TONES[status]}>{t(`status.${status}`)}</Badge>;
}

const RUN_TONES: Record<Run['status'], AlertTone | 'neutral'> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  failed: 'error',
};

export function RunStatusBadge({ status }: { status: Run['status'] }) {
  const { t } = useTranslation();
  return <Badge tone={RUN_TONES[status]}>{t(`runStatus.${status}`)}</Badge>;
}

export function ErrorAlert({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  const message =
    error instanceof ApiError
      ? [
          error.problem.detail ?? error.problem.title,
          ...(error.problem.errors ?? []).map((e) => `${e.path}: ${e.message}`),
        ]
          .filter(Boolean)
          .join(' · ')
      : t('common.unexpectedError');
  return <Alert tone="error">{message}</Alert>;
}

/** Botão que abre um campo de motivo antes de confirmar (ações registradas com autor e motivo). */
export function ActionWithReason({
  label,
  variant = 'secondary',
  onConfirm,
  busy,
}: {
  label: string;
  variant?: 'primary' | 'secondary' | 'danger';
  onConfirm: (reason: string) => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!open) {
    return (
      <Button
        variant={variant}
        onClick={() => {
          setOpen(true);
        }}
      >
        {label}
      </Button>
    );
  }
  return (
    <form
      className="flex w-full flex-col gap-2 rounded-md border border-slate-200 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm(reason);
        setOpen(false);
        setReason('');
      }}
    >
      <TextAreaField
        label={`${label} — ${t('common.reason')}`}
        hint={t('common.reasonHint')}
        required
        rows={2}
        value={reason}
        onChange={(event) => {
          setReason(event.target.value);
        }}
      />
      <div className="flex gap-2">
        <Button type="submit" variant={variant} disabled={busy === true || reason.trim() === ''}>
          {t('common.confirm')}
        </Button>
        <Button
          onClick={() => {
            setOpen(false);
          }}
        >
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** Lê um campo numérico opcional: vazio = `null` (ilimitado). */
export function parseOptionalInt(value: string): number | null {
  return value.trim() === '' ? null : Number.parseInt(value, 10);
}

/** "147,00" ou "147" → 14700 centavos. */
export function parseReais(value: string): number {
  const normalized = value.trim().replace(/\./g, '').replace(',', '.');
  return Math.round(Number.parseFloat(normalized || '0') * 100);
}

export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}
