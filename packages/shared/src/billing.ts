/**
 * Regras de cobrança puras (seções 3.2 e 3.6.1): preço efetivo de cada modo de cobrança e pró-rata
 * de troca de plano. Dinheiro em centavos inteiros (ADR-0013); dias contados no calendário de
 * São Paulo, como datas `AAAA-MM-DD`.
 */
import { addDays, daysBetween, parseCalendarDate, type CalendarDate } from './dates.ts';
import { applyBasisPoints, assertCents, MoneyError, type BasisPoints, type Cents } from './money.ts';

export type BillingCycle = 'monthly' | 'yearly';

export const CYCLE_MONTHS: Record<BillingCycle, number> = { monthly: 1, yearly: 12 };

/** Soma meses a uma data; o dia que não existe no mês de destino vira o último dia dele (31/01 + 1 → 28/02). */
export function addMonthsClamped(date: CalendarDate, months: number): CalendarDate {
  if (!Number.isInteger(months)) throw new RangeError('months precisa ser inteiro');
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return parseCalendarDate(
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  );
}

/** Fim (exclusivo) do ciclo que começa em `start`. */
export function cycleEnd(start: CalendarDate, cycle: BillingCycle): CalendarDate {
  return addMonthsClamped(start, CYCLE_MONTHS[cycle]);
}

/** Termos de cobrança de um cliente (o mesmo formato do master, em camelCase). */
export type BillingTerms =
  | { mode: 'standard' }
  | { mode: 'custom_price'; customPriceCents: Cents }
  | {
      mode: 'discount';
      discount:
        | { kind: 'percent'; value: BasisPoints; months: number | null }
        | { kind: 'fixed'; value: Cents; months: number | null };
    }
  | { mode: 'courtesy' };

/**
 * Valor de um ciclo para o cliente. `listPriceCents` é o preço do plano no ciclo do cliente (mensal
 * ou anual); `customPriceCents` já é o valor por ciclo. `discountCyclesUsed` conta quantos ciclos já
 * foram pagos com desconto: passado o prazo (`months`), volta o preço cheio.
 */
export function effectivePriceCents(listPriceCents: Cents, terms: BillingTerms, discountCyclesUsed = 0): Cents {
  assertCents(listPriceCents, 'preço do plano');
  switch (terms.mode) {
    case 'standard':
      return listPriceCents;
    case 'custom_price':
      assertCents(terms.customPriceCents, 'preço personalizado');
      return terms.customPriceCents;
    case 'courtesy':
      return 0;
    case 'discount': {
      const { discount } = terms;
      if (discount.months !== null && discountCyclesUsed >= discount.months) return listPriceCents;
      const off = discount.kind === 'percent' ? applyBasisPoints(listPriceCents, discount.value) : discount.value;
      return Math.max(0, listPriceCents - off);
    }
  }
}

/** O desconto ainda vale no próximo ciclo? (`false` também para quem não está em desconto.) */
export function discountStillActive(terms: BillingTerms, discountCyclesUsed: number): boolean {
  return terms.mode === 'discount' && (terms.discount.months === null || discountCyclesUsed < terms.discount.months);
}

export interface ProrationInput {
  /** Início do ciclo atual (vencimento da cobrança já paga) e o ciclo dele. */
  cycleStart: CalendarDate;
  currentCycle: BillingCycle;
  /** Valor efetivo que o cliente paga hoje por ciclo (já com desconto ou preço personalizado). */
  currentPriceCents: Cents;
  /** Valor efetivo do plano novo, no ciclo novo. */
  newPriceCents: Cents;
  newCycle: BillingCycle;
  /** Dia da troca. */
  changeDate: CalendarDate;
}

export interface ProrationResult {
  /** `charge`: cobrança avulsa (upgrade); `credit`: abatimento na próxima fatura (downgrade). */
  kind: 'charge' | 'credit' | 'none';
  amountCents: Cents;
  /** Dias de `changeDate` (inclusive) até o fim do ciclo (exclusivo). */
  remainingDays: number;
  cycleDays: number;
  /** Fim do ciclo atual: quando a assinatura passa a cobrar o valor (e o ciclo) novo. */
  cycleEnd: CalendarDate;
}

/**
 * Pró-rata da seção 3.6.1: `diferença × dias restantes ÷ dias do ciclo`, arredondada (meio para
 * cima) uma única vez, em centavos.
 *
 * Na troca entre mensal e anual, a "diferença" compara os preços na mesma base de tempo: o preço do
 * ciclo novo é levado à duração do ciclo atual (`novo × dias do ciclo atual ÷ dias do ciclo novo`).
 * O ciclo atual não muda de data; o ciclo novo começa no vencimento seguinte.
 *
 * Exemplo: ciclo de 30 dias, troca de R$ 147 para R$ 397 com 10 dias restantes → (397 − 147) × 10 ÷ 30
 * = R$ 83,33 de cobrança avulsa.
 */
export function prorate(input: ProrationInput): ProrationResult {
  assertCents(input.currentPriceCents, 'preço atual');
  assertCents(input.newPriceCents, 'preço novo');
  if (input.currentPriceCents < 0 || input.newPriceCents < 0) throw new MoneyError('preço negativo');

  const end = cycleEnd(input.cycleStart, input.currentCycle);
  const cycleDays = daysBetween(input.cycleStart, end);
  if (daysBetween(input.cycleStart, input.changeDate) < 0 || daysBetween(input.changeDate, end) <= 0) {
    throw new RangeError('a data da troca precisa estar dentro do ciclo atual');
  }
  const remainingDays = daysBetween(input.changeDate, end);
  const newCycleDays = daysBetween(input.cycleStart, cycleEnd(input.cycleStart, input.newCycle));

  // (novo × diasCiclo ÷ diasCicloNovo − atual) × restantes ÷ diasCiclo, numa fração só (sem perda).
  const numerator =
    (BigInt(input.newPriceCents) * BigInt(cycleDays) - BigInt(input.currentPriceCents) * BigInt(newCycleDays)) *
    BigInt(remainingDays);
  const denominator = BigInt(newCycleDays) * BigInt(cycleDays);
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const rounded = (abs % denominator) * 2n >= denominator ? quotient + 1n : quotient;
  const amountCents = Number(rounded);

  return {
    kind: amountCents === 0 ? 'none' : negative ? 'credit' : 'charge',
    amountCents,
    remainingDays,
    cycleDays,
    cycleEnd: end,
  };
}

/** Equivalente mensal de um valor por ciclo (MRR), arredondado. */
export function monthlyEquivalentCents(amountCents: Cents, cycle: BillingCycle): Cents {
  assertCents(amountCents);
  return cycle === 'monthly' ? amountCents : Math.round(amountCents / 12);
}

/** Vencimento a `days` dias de `date` (atalho usado por cobranças avulsas: upgrade vence em 3 dias). */
export function dueIn(date: CalendarDate, days: number): CalendarDate {
  return addDays(date, days);
}
