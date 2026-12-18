import { describe, expect, it } from 'vitest';
import {
  applyBasisPoints,
  centsToDecimalString,
  formatBRL,
  MoneyError,
  mulDivRoundHalfUp,
  parseDecimalToCents,
} from './money.ts';

describe('mulDivRoundHalfUp', () => {
  it('calcula a × b ÷ c com arredondamento meio para cima', () => {
    expect(mulDivRoundHalfUp(25_000, 15, 30)).toBe(12_500);
    expect(mulDivRoundHalfUp(1, 1, 2)).toBe(1); // 0,5 → 1
    expect(mulDivRoundHalfUp(1, 1, 3)).toBe(0); // 0,333 → 0
    expect(mulDivRoundHalfUp(2, 1, 3)).toBe(1); // 0,666 → 1
  });

  it('é simétrico para valores negativos (crédito)', () => {
    expect(mulDivRoundHalfUp(-1, 1, 2)).toBe(-1);
    expect(mulDivRoundHalfUp(-25_000, 15, 30)).toBe(-12_500);
    expect(mulDivRoundHalfUp(25_000, -15, 30)).toBe(-12_500);
  });

  it('não perde precisão com valores grandes', () => {
    // 9.147,00 × 364 ÷ 365 = 9.121,94... → 912.194 centavos
    expect(mulDivRoundHalfUp(914_700, 364, 365)).toBe(912_194);
    expect(mulDivRoundHalfUp(Number.MAX_SAFE_INTEGER, 1, 1)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('recusa entradas não inteiras, divisão por zero e estouro', () => {
    expect(() => mulDivRoundHalfUp(1.5, 1, 1)).toThrow(MoneyError);
    expect(() => mulDivRoundHalfUp(1, 1, 0)).toThrow(MoneyError);
    expect(() => mulDivRoundHalfUp(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(MoneyError);
  });
});

describe('applyBasisPoints', () => {
  it('aplica percentuais em pontos-base', () => {
    expect(applyBasisPoints(14_700, 1_500)).toBe(2_205); // 15% de R$ 147,00
    expect(applyBasisPoints(999, 5_000)).toBe(500); // 50% de 9,99 = 4,995 → 5,00
  });
});

describe('conversões', () => {
  it('converte decimal para centavos sem float', () => {
    expect(parseDecimalToCents('147')).toBe(14_700);
    expect(parseDecimalToCents('147.9')).toBe(14_790);
    expect(parseDecimalToCents('0.07')).toBe(7);
    expect(parseDecimalToCents('-3.50')).toBe(-350);
    expect(() => parseDecimalToCents('1.497,00')).toThrow(MoneyError);
    expect(() => parseDecimalToCents('1.999')).toThrow(MoneyError);
  });

  it('converte centavos para decimal', () => {
    expect(centsToDecimalString(14_790)).toBe('147.90');
    expect(centsToDecimalString(7)).toBe('0.07');
    expect(centsToDecimalString(-350)).toBe('-3.50');
  });

  it('formata em reais', () => {
    expect(formatBRL(149_700).replace(/\s/g, ' ')).toBe('R$ 1.497,00');
  });
});
