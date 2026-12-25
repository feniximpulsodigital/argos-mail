/**
 * Tempo (ADR-0013): instantes são gravados em UTC; ciclos de cobrança, vencimentos e pró-rata
 * contam **dias de calendário em America/Sao_Paulo**. Toda regra que depende de "agora" recebe
 * um `Clock`, para que os testes controlem o relógio.
 */

export const BILLING_TIME_ZONE = 'America/Sao_Paulo';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export interface ControlledClock extends Clock {
  set(instant: Date | string): void;
  advanceMs(ms: number): void;
}

/** Relógio controlável para testes. */
export function fixedClock(start: Date | string): ControlledClock {
  let current = new Date(start);
  if (Number.isNaN(current.getTime())) throw new RangeError(`instante inválido: ${String(start)}`);
  return {
    now: () => new Date(current),
    set: (instant) => {
      current = new Date(instant);
    },
    advanceMs: (ms) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

/** Data de calendário no formato ISO `AAAA-MM-DD`. */
export type CalendarDate = string & { readonly __brand: 'CalendarDate' };

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** Valida e converte uma string `AAAA-MM-DD` (rejeita datas impossíveis como 2026-02-30). */
export function parseCalendarDate(value: string): CalendarDate {
  const match = CALENDAR_DATE.exec(value);
  if (!match) throw new RangeError(`data inválida (esperado AAAA-MM-DD): "${value}"`);
  const [, y, m, d] = match.map(Number);
  const utc = new Date(Date.UTC(y ?? 0, (m ?? 0) - 1, d ?? 0));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() + 1 !== m || utc.getUTCDate() !== d) {
    throw new RangeError(`data inexistente: "${value}"`);
  }
  return value as CalendarDate;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** Data de calendário de um instante num fuso (padrão: São Paulo). */
export function toCalendarDate(instant: Date, timeZone: string = BILLING_TIME_ZONE): CalendarDate {
  if (Number.isNaN(instant.getTime())) throw new RangeError('instante inválido');
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return parseCalendarDate(`${get('year')}-${get('month')}-${get('day')}`);
}

function toUtcMidnight(date: CalendarDate): number {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y ?? 0, (m ?? 0) - 1, d ?? 0);
}

/** Quantidade de dias de `from` até `to` (negativa se `to` vier antes). */
export function daysBetween(from: CalendarDate, to: CalendarDate): number {
  return Math.round((toUtcMidnight(to) - toUtcMidnight(from)) / DAY_MS);
}

/** Soma (ou subtrai) dias a uma data de calendário. */
export function addDays(date: CalendarDate, days: number): CalendarDate {
  if (!Number.isInteger(days)) throw new RangeError('days precisa ser inteiro');
  const shifted = new Date(toUtcMidnight(date) + days * DAY_MS);
  return parseCalendarDate(shifted.toISOString().slice(0, 10));
}

/**
 * Primeiro instante do dia de calendário de `instant` no fuso (meia-noite local). Busca pelo
 * deslocamento do fuso naquele dia, sem supor que ele seja fixo.
 */
export function startOfCalendarDay(instant: Date, timeZone: string = BILLING_TIME_ZONE): Date {
  const date = toCalendarDate(instant, timeZone);
  const midnightUtc = toUtcMidnight(date);
  // O deslocamento fica entre -14h e +14h: a meia-noite local está nesse intervalo em torno da UTC.
  for (let offsetMinutes = -14 * 60; offsetMinutes <= 14 * 60; offsetMinutes += 15) {
    const candidate = new Date(midnightUtc + offsetMinutes * 60_000);
    if (
      toCalendarDate(candidate, timeZone) === date &&
      toCalendarDate(new Date(candidate.getTime() - 1), timeZone) !== date
    ) {
      return candidate;
    }
  }
  return new Date(midnightUtc);
}

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** Deslocamento do fuso (ms) naquele instante: hora local menos UTC. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Data e hora de parede (`AAAA-MM-DDTHH:mm`) num fuso → instante. Na hora que não existe (início do
 * horário de verão) cai no primeiro instante válido depois dela.
 */
export function zonedTimeToInstant(local: string, timeZone: string): Date {
  const match = LOCAL_DATE_TIME.exec(local);
  if (!match) throw new RangeError(`data e hora inválida: ${local}`);
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let instant = wall - zoneOffsetMs(new Date(wall), timeZone);
  // Segunda passada: o deslocamento pode mudar entre o palpite e o resultado (troca de horário).
  instant = wall - zoneOffsetMs(new Date(instant), timeZone);
  return new Date(instant);
}

/** Fuso IANA válido para o `Intl` deste runtime. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}
