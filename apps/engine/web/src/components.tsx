import { Alert, ApiError, Button } from '@argos/ui';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export function PageHeader({ title, intro, actions }: { title: ReactNode; intro?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{title}</h1>
        {intro && <p className="mt-1 max-w-2xl text-sm text-slate-600">{intro}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Section({ title, children, actions }: { title?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
      {(title ?? actions) && (
        <div className="mb-4 flex items-center justify-between gap-2">
          {title && <h2 className="text-lg font-semibold">{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function problemMessage(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError)) return fallback;
  return [
    error.problem.detail ?? error.problem.title,
    ...(error.problem.errors ?? []).map((e) => `${e.path}: ${e.message}`),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function ErrorAlert({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  return <Alert tone="error">{problemMessage(error, t('common.unexpectedError'))}</Alert>;
}

/** Botão de ação destrutiva com segunda confirmação no próprio lugar (sem diálogo do navegador). */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  busy,
}: {
  label: string;
  confirmLabel?: string;
  onConfirm: () => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  if (!armed)
    return (
      <Button
        variant="secondary"
        onClick={() => {
          setArmed(true);
        }}
      >
        {label}
      </Button>
    );
  return (
    <span className="inline-flex gap-2">
      <Button
        variant="danger"
        disabled={busy === true}
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
      >
        {confirmLabel ?? t('common.confirmAction', { action: label })}
      </Button>
      <Button
        variant="secondary"
        onClick={() => {
          setArmed(false);
        }}
      >
        {t('common.cancel')}
      </Button>
    </span>
  );
}

export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-200 text-xs uppercase text-slate-500">
          <tr>
            {head.map((cell, index) => (
              <th key={index} className="px-2 py-2 font-medium">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">{children}</tbody>
      </table>
      {empty}
    </div>
  );
}

export function Cell({ children, className }: { children?: ReactNode; className?: string }) {
  return <td className={`px-2 py-2 align-top ${className ?? ''}`}>{children}</td>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-slate-500">{children}</p>;
}

/** Barra de uso de um limite do plano; sem limite (null) mostra só o número. */
export function UsageBar({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const tone = pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-brand-600';
  return (
    <div className="flex flex-col gap-1">
      <div className="flex justify-between text-sm">
        <span className="font-medium">{label}</span>
        <span className="text-slate-600">
          {used.toLocaleString('pt-BR')} / {limit === null ? '∞' : limit.toLocaleString('pt-BR')}
        </span>
      </div>
      {limit !== null && (
        <div className="h-2 rounded bg-slate-100">
          <div className={`h-2 rounded ${tone}`} style={{ width: `${String(pct)}%` }} />
        </div>
      )}
    </div>
  );
}

export function Checkbox({
  label,
  checked,
  onChange,
  hint,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: ReactNode;
}) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input
        type="checkbox"
        className="mt-0.5"
        checked={checked}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
      />
      <span>
        {label}
        {hint && <span className="block text-xs text-slate-500">{hint}</span>}
      </span>
    </label>
  );
}
