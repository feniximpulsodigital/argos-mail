import { describe, expect, it } from 'vitest';
import { addMonthsClamped, cycleEnd, effectivePriceCents, monthlyEquivalentCents, prorate } from './billing.ts';
import { parseCalendarDate } from './dates.ts';

const d = parseCalendarDate;

describe('addMonthsClamped / cycleEnd', () => {
  it('soma meses e ajusta para o último dia do mês', () => {
    expect(addMonthsClamped(d('2027-01-31'), 1)).toBe('2027-02-28');
    expect(addMonthsClamped(d('2028-01-31'), 1)).toBe('2028-02-29');
    expect(addMonthsClamped(d('2026-12-15'), 1)).toBe('2027-01-15');
    expect(addMonthsClamped(d('2028-02-29'), 12)).toBe('2029-02-28');
    expect(addMonthsClamped(d('2027-03-31'), -1)).toBe('2027-02-28');
  });

  it('ciclo mensal e anual', () => {
    expect(cycleEnd(d('2027-01-10'), 'monthly')).toBe('2027-02-10');
    expect(cycleEnd(d('2027-01-10'), 'yearly')).toBe('2028-01-10');
  });
});

describe('effectivePriceCents', () => {
  it('padrão, preço personalizado e cortesia', () => {
    expect(effectivePriceCents(39_700, { mode: 'standard' })).toBe(39_700);
    expect(effectivePriceCents(39_700, { mode: 'custom_price', customPriceCents: 25_000 })).toBe(25_000);
    expect(effectivePriceCents(39_700, { mode: 'courtesy' })).toBe(0);
  });

  it('desconto percentual e fixo, permanente ou por N ciclos', () => {
    const percent = { mode: 'discount', discount: { kind: 'percent', value: 1500, months: 3 } } as const;
    expect(effectivePriceCents(39_700, percent, 0)).toBe(33_745);
    expect(effectivePriceCents(39_700, percent, 2)).toBe(33_745);
    expect(effectivePriceCents(39_700, percent, 3)).toBe(39_700);
    const fixed = { mode: 'discount', discount: { kind: 'fixed', value: 50_000, months: null } } as const;
    expect(effectivePriceCents(39_700, fixed, 99)).toBe(0);
  });
});

describe('prorate (seção 3.6.1)', () => {
  const base = { cycleStart: d('2027-01-01'), currentCycle: 'monthly', newCycle: 'monthly' } as const;

  it('upgrade no meio do ciclo: diferença × restantes ÷ dias do ciclo', () => {
    // Janeiro tem 31 dias; troca em 22/01 deixa 10 dias (22..31).
    const result = prorate({ ...base, currentPriceCents: 14_700, newPriceCents: 39_700, changeDate: d('2027-01-22') });
    expect(result).toEqual({
      kind: 'charge',
      amountCents: 8_065,
      remainingDays: 10,
      cycleDays: 31,
      cycleEnd: '2027-02-01',
    });
  });

  it('downgrade gera crédito do mesmo valor (simétrico)', () => {
    const result = prorate({ ...base, currentPriceCents: 39_700, newPriceCents: 14_700, changeDate: d('2027-01-22') });
    expect(result.kind).toBe('credit');
    expect(result.amountCents).toBe(8_065);
  });

  it('troca no mesmo dia em que o ciclo começou cobra a diferença inteira', () => {
    const result = prorate({ ...base, currentPriceCents: 14_700, newPriceCents: 39_700, changeDate: d('2027-01-01') });
    expect(result).toMatchObject({ kind: 'charge', amountCents: 25_000, remainingDays: 31 });
  });

  it('último dia do ciclo cobra um dia', () => {
    const result = prorate({ ...base, currentPriceCents: 14_700, newPriceCents: 39_700, changeDate: d('2027-01-31') });
    expect(result).toMatchObject({ kind: 'charge', amountCents: 806, remainingDays: 1 });
  });

  it('data fora do ciclo é erro (inclusive o dia do vencimento seguinte)', () => {
    expect(() => prorate({ ...base, currentPriceCents: 1, newPriceCents: 2, changeDate: d('2027-02-01') })).toThrow(
      RangeError,
    );
    expect(() => prorate({ ...base, currentPriceCents: 1, newPriceCents: 2, changeDate: d('2026-12-31') })).toThrow(
      RangeError,
    );
  });

  it('mensal → anual: o anual é levado à base do ciclo atual', () => {
    // Anual de R$ 4.047 em base de 31 dias (ano de 365): 4047 × 31 ÷ 365 = 343,72; menos 147 = 196,72
    // por ciclo; × 10 ÷ 31 = 63,46.
    const result = prorate({
      ...base,
      newCycle: 'yearly',
      currentPriceCents: 14_700,
      newPriceCents: 404_700,
      changeDate: d('2027-01-22'),
    });
    expect(result).toMatchObject({ kind: 'charge', amountCents: 6_346, cycleEnd: '2027-02-01' });
  });

  it('anual → mensal: mensal levado à base anual', () => {
    // Ciclo anual de 2027-01-01 (365 dias); troca em 2027-07-02 deixa 183 dias. O mensal de 147 em base
    // anual vale 147 × 365 ÷ 31 = 1.730,81, mais caro que o anual de 1.497: cobra 233,81 × 183 ÷ 365 = 117,22.
    const result = prorate({
      cycleStart: d('2027-01-01'),
      currentCycle: 'yearly',
      newCycle: 'monthly',
      currentPriceCents: 149_700,
      newPriceCents: 14_700,
      changeDate: d('2027-07-02'),
    });
    expect(result).toMatchObject({ kind: 'charge', remainingDays: 183, cycleDays: 365 });
    expect(result.amountCents).toBe(11_722);
  });

  it('desconto ativo e preço personalizado entram como preço efetivo', () => {
    const discounted = effectivePriceCents(14_700, {
      mode: 'discount',
      discount: { kind: 'percent', value: 5000, months: null },
    });
    const result = prorate({
      ...base,
      currentPriceCents: discounted,
      newPriceCents: 39_700,
      changeDate: d('2027-01-22'),
    });
    // (397 − 73,50) × 10 ÷ 31 = 104,35
    expect(result).toMatchObject({ kind: 'charge', amountCents: 10_435 });

    const custom = effectivePriceCents(14_700, { mode: 'custom_price', customPriceCents: 20_000 });
    const same = prorate({ ...base, currentPriceCents: custom, newPriceCents: custom, changeDate: d('2027-01-22') });
    expect(same).toMatchObject({ kind: 'none', amountCents: 0 });
  });

  it('cortesia não gera cobrança nem crédito', () => {
    const result = prorate({ ...base, currentPriceCents: 0, newPriceCents: 0, changeDate: d('2027-01-15') });
    expect(result).toMatchObject({ kind: 'none', amountCents: 0 });
  });
});

describe('monthlyEquivalentCents', () => {
  it('anual vira mensal', () => {
    expect(monthlyEquivalentCents(149_700, 'yearly')).toBe(12_475);
    expect(monthlyEquivalentCents(14_700, 'monthly')).toBe(14_700);
  });
});
