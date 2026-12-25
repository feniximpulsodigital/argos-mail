import { describe, expect, it } from 'vitest';
import {
  addDays,
  daysBetween,
  fixedClock,
  isValidTimeZone,
  parseCalendarDate,
  startOfCalendarDay,
  toCalendarDate,
  zonedTimeToInstant,
} from './dates.ts';

describe('toCalendarDate', () => {
  it('usa o dia de São Paulo, não o de UTC', () => {
    // 22h de 31/12 em São Paulo (UTC−3) já é 01/01 em UTC.
    const instant = new Date('2027-01-01T01:00:00Z');
    expect(toCalendarDate(instant)).toBe('2026-12-31');
    expect(toCalendarDate(instant, 'UTC')).toBe('2027-01-01');
  });
});

describe('parseCalendarDate', () => {
  it('aceita datas válidas, inclusive 29/02 em ano bissexto', () => {
    expect(parseCalendarDate('2028-02-29')).toBe('2028-02-29');
  });

  it('recusa formato errado e datas inexistentes', () => {
    expect(() => parseCalendarDate('2026-2-1')).toThrow(RangeError);
    expect(() => parseCalendarDate('2027-02-29')).toThrow(RangeError);
    expect(() => parseCalendarDate('2026-13-01')).toThrow(RangeError);
  });
});

describe('daysBetween e addDays', () => {
  it('conta dias de calendário', () => {
    const d = parseCalendarDate;
    expect(daysBetween(d('2026-12-18'), d('2027-01-18'))).toBe(31);
    expect(daysBetween(d('2027-01-18'), d('2026-12-18'))).toBe(-31);
    expect(daysBetween(d('2028-02-01'), d('2028-03-01'))).toBe(29);
    expect(daysBetween(d('2026-12-18'), d('2026-12-18'))).toBe(0);
  });

  it('soma dias atravessando meses e anos', () => {
    const d = parseCalendarDate;
    expect(addDays(d('2026-12-31'), 1)).toBe('2027-01-01');
    expect(addDays(d('2028-03-01'), -1)).toBe('2028-02-29');
  });
});

describe('fixedClock', () => {
  it('permite controlar o tempo nos testes', () => {
    const clock = fixedClock('2026-12-18T12:00:00Z');
    clock.advanceMs(60_000);
    expect(clock.now().toISOString()).toBe('2026-12-18T12:01:00.000Z');
    clock.set('2027-01-01T00:00:00Z');
    expect(clock.now().toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('startOfCalendarDay', () => {
  it('devolve a meia-noite de São Paulo (UTC-3) do dia do instante', () => {
    expect(startOfCalendarDay(new Date('2026-12-24T02:30:00Z')).toISOString()).toBe('2026-12-23T03:00:00.000Z');
    expect(startOfCalendarDay(new Date('2026-12-24T03:00:00Z')).toISOString()).toBe('2026-12-24T03:00:00.000Z');
    expect(startOfCalendarDay(new Date('2026-06-01T12:00:00Z'), 'UTC').toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });
});

describe('zonedTimeToInstant', () => {
  it('converte a hora de parede do fuso escolhido', () => {
    expect(zonedTimeToInstant('2026-12-24T09:00', 'America/Sao_Paulo').toISOString()).toBe('2026-12-24T12:00:00.000Z');
    expect(zonedTimeToInstant('2026-12-24T09:00', 'America/Manaus').toISOString()).toBe('2026-12-24T13:00:00.000Z');
    expect(zonedTimeToInstant('2026-07-01T09:00', 'Europe/Lisbon').toISOString()).toBe('2026-07-01T08:00:00.000Z');
    expect(zonedTimeToInstant('2026-01-01T09:00', 'Europe/Lisbon').toISOString()).toBe('2026-01-01T09:00:00.000Z');
  });

  it('recusa formato inválido e reconhece fusos', () => {
    expect(() => zonedTimeToInstant('24/12/2026 09:00', 'America/Sao_Paulo')).toThrow(RangeError);
    expect(isValidTimeZone('America/Sao_Paulo')).toBe(true);
    expect(isValidTimeZone('Marte/Olympus')).toBe(false);
  });
});
