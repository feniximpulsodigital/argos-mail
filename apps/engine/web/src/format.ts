export { formatBRL } from '@argos/shared/money';

const dateTime = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'America/Sao_Paulo',
});

export function formatDateTime(value: string | null | undefined): string {
  return value ? dateTime.format(new Date(value)) : '—';
}

/** Data de calendário `AAAA-MM-DD` → `DD/MM/AAAA`. */
export function formatDate(value: string | null | undefined): string {
  return value ? value.slice(0, 10).split('-').reverse().join('/') : '—';
}

export function fullName(person: { first_name: string | null; last_name: string | null }): string {
  return [person.first_name, person.last_name].filter(Boolean).join(' ');
}
