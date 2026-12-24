export { formatDocument } from '@argos/shared/documents';
export { formatBRL } from '@argos/shared/money';

const dateTime = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'America/Sao_Paulo',
});

export function formatDateTime(value: string | null | undefined): string {
  return value ? dateTime.format(new Date(value)) : '—';
}

export function formatLimit(value: number | null): string {
  return value === null ? '∞' : value.toLocaleString('pt-BR');
}

/** Data de calendário `AAAA-MM-DD` → `DD/MM/AAAA` (sem fuso: já é o dia em São Paulo). */
export function formatDate(value: string | null | undefined): string {
  return value ? value.split('-').reverse().join('/') : '—';
}
