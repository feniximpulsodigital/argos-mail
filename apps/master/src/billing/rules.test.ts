import { parseCalendarDate } from '@argos/shared/dates';
import { describe, expect, it } from 'vitest';
import { DEFAULT_COST_SETTINGS } from '../db/schema.ts';
import { computeOverage, eventForStatus, previousMonth } from './dunning.ts';
import { margin, sendCostCents } from './finance.ts';

describe('excedente do mês', () => {
  const prices = { per_thousand_emails_cents: 300, per_thousand_contacts_cents: 2_000 };

  it('cobra proporcional ao que passou do limite', () => {
    expect(
      computeOverage(
        { emailsSent: 35_000, contactsPeak: 3_500 },
        { emails_per_month: 30_000, contacts: 3_000 },
        prices,
      ),
    ).toEqual({ emailsSent: 35_000, emailsOver: 5_000, contactsPeak: 3_500, contactsOver: 500, amountCents: 2_500 });
  });

  it('dentro do limite ou ilimitado não cobra; frações arredondam meio para cima', () => {
    expect(
      computeOverage({ emailsSent: 100, contactsPeak: 10 }, { emails_per_month: 30_000, contacts: 3_000 }, prices)
        .amountCents,
    ).toBe(0);
    expect(
      computeOverage({ emailsSent: 10 ** 7, contactsPeak: 10 ** 6 }, { emails_per_month: null, contacts: null }, prices)
        .amountCents,
    ).toBe(0);
    // 1 email acima: 0,3 centavo → 0; 2 emails: 0,6 → 1.
    expect(
      computeOverage({ emailsSent: 30_001, contactsPeak: 0 }, { emails_per_month: 30_000, contacts: null }, prices)
        .amountCents,
    ).toBe(0);
    expect(
      computeOverage({ emailsSent: 30_002, contactsPeak: 0 }, { emails_per_month: 30_000, contacts: null }, prices)
        .amountCents,
    ).toBe(1);
  });
});

describe('reconciliação', () => {
  it('sintetiza o evento que leva o espelho ao status da API', () => {
    expect(eventForStatus('RECEIVED', true)).toBe('PAYMENT_RECEIVED');
    expect(eventForStatus('RECEIVED_IN_CASH', true)).toBe('PAYMENT_RECEIVED');
    expect(eventForStatus('CONFIRMED', true)).toBe('PAYMENT_CONFIRMED');
    expect(eventForStatus('OVERDUE', true)).toBe('PAYMENT_OVERDUE');
    expect(eventForStatus('PENDING', false)).toBe('PAYMENT_CREATED');
    expect(eventForStatus('PENDING', true)).toBe('PAYMENT_UPDATED');
  });

  it('mês anterior atravessa a virada do ano', () => {
    expect(previousMonth(parseCalendarDate('2027-01-01'))).toBe('2026-12');
    expect(previousMonth(parseCalendarDate('2027-03-31'))).toBe('2027-02');
  });
});

describe('margem estimada', () => {
  it('custo de envio da semente: US$ 0,20 por mil a R$ 5,80 ≈ R$ 1,16 por mil', () => {
    expect(sendCostCents(1_000, DEFAULT_COST_SETTINGS)).toBe(116);
    expect(sendCostCents(30_000, DEFAULT_COST_SETTINGS)).toBe(3_480);
  });

  it('preço − envio − infraestrutura − taxas − impostos', () => {
    const costs = {
      ...DEFAULT_COST_SETTINGS,
      infra_cost_cents_per_silo: 2_000,
      payment_fee_bp: 199,
      payment_fee_fixed_cents: 49,
      tax_bp: 600,
    };
    expect(margin({ revenueMonthlyCents: 14_700, emailsLast30Days: 30_000, paymentsPerMonth: 1 }, costs)).toEqual({
      revenue_cents: 14_700,
      send_cost_cents: 3_480,
      infra_cost_cents: 2_000,
      payment_fee_cents: 293 + 49,
      tax_cents: 882,
      margin_cents: 14_700 - 3_480 - 2_000 - 342 - 882,
    });
  });

  it('cortesia (receita zero) não paga taxa de cobrança e fica negativa', () => {
    const result = margin(
      { revenueMonthlyCents: 0, emailsLast30Days: 1_000, paymentsPerMonth: 1 },
      DEFAULT_COST_SETTINGS,
    );
    expect(result.payment_fee_cents).toBe(0);
    expect(result.margin_cents).toBe(-116);
  });
});
