/**
 * Dinheiro (ADR-0013): valores em BRL são sempre **centavos inteiros**; nunca `float`.
 * Cálculos intermediários usam BigInt para não perder precisão, e o arredondamento acontece
 * uma única vez, no fim.
 */

/** Centavos de real (inteiro seguro). */
export type Cents = number;

/** Pontos-base: 1% = 100 bp; 100% = 10_000 bp. */
export type BasisPoints = number;

export const BASIS_POINTS_PER_UNIT = 10_000;

export class MoneyError extends Error {
  override readonly name = 'MoneyError';
}

/** Garante que o valor é um inteiro seguro (centavos válidos). */
export function assertCents(value: number, label = 'valor'): asserts value is Cents {
  if (!Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} precisa ser um número inteiro de centavos (recebido: ${String(value)})`);
  }
}

/**
 * Calcula `a × b ÷ c` em inteiros e arredonda o **módulo** "meio para cima", preservando o sinal
 * (assim, cobrança e crédito do mesmo valor ficam simétricos).
 */
export function mulDivRoundHalfUp(a: number, b: number, c: number): number {
  assertCents(a, 'a');
  assertCents(b, 'b');
  assertCents(c, 'c');
  if (c === 0) throw new MoneyError('divisão por zero');

  const numerator = BigInt(a) * BigInt(b);
  const denominator = BigInt(c);
  const negative = numerator < 0n !== denominator < 0n;
  const absNumerator = numerator < 0n ? -numerator : numerator;
  const absDenominator = denominator < 0n ? -denominator : denominator;

  const quotient = absNumerator / absDenominator;
  const remainder = absNumerator % absDenominator;
  const rounded = remainder * 2n >= absDenominator ? quotient + 1n : quotient;
  const result = negative ? -rounded : rounded;

  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyError('resultado fora da faixa de inteiros seguros');
  }
  return Number(result);
}

/** Aplica um percentual em pontos-base a um valor em centavos (ex.: 15% = 1500 bp). */
export function applyBasisPoints(amount: Cents, rate: BasisPoints): Cents {
  return mulDivRoundHalfUp(amount, rate, BASIS_POINTS_PER_UNIT);
}

/** Converte uma string decimal em reais ("147", "147.9", "1.497,00" não) para centavos, sem float. */
export function parseDecimalToCents(value: string): Cents {
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new MoneyError(`valor decimal inválido: "${value}"`);
  const [, sign, integerPart = '0', fraction = ''] = match;
  const cents = Number(integerPart) * 100 + Number(fraction.padEnd(2, '0'));
  assertCents(cents);
  return sign ? -cents : cents;
}

/** Converte centavos para a string decimal usada por APIs externas (ex.: Asaas): 14790 → "147.90". */
export function centsToDecimalString(amount: Cents): string {
  assertCents(amount);
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const reais = Math.trunc(abs / 100);
  const centavos = abs % 100;
  return `${sign}${String(reais)}.${String(centavos).padStart(2, '0')}`;
}

const brlFormatter = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Formata centavos para exibição: 14790 → "R$ 147,90". */
export function formatBRL(amount: Cents): string {
  assertCents(amount);
  return brlFormatter.format(amount / 100);
}
