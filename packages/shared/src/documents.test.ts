import { describe, expect, it } from 'vitest';
import { formatDocument, validateDocument } from './documents.ts';

describe('validateDocument', () => {
  it('aceita CPF válido, com ou sem pontuação', () => {
    expect(validateDocument('529.982.247-25')).toEqual({ ok: true, type: 'cpf', value: '52998224725' });
    expect(validateDocument('52998224725').ok).toBe(true);
  });

  it('aceita CNPJ numérico válido', () => {
    expect(validateDocument('11.222.333/0001-81')).toEqual({ ok: true, type: 'cnpj', value: '11222333000181' });
  });

  it('aceita CNPJ alfanumérico válido (exemplo da Receita: 12.ABC.345/01DE-35)', () => {
    expect(validateDocument('12.ABC.345/01DE-35')).toEqual({ ok: true, type: 'cnpj', value: '12ABC34501DE35' });
    expect(validateDocument('12abc34501de35').ok).toBe(true);
  });

  it.each([
    ['529.982.247-24', 'invalid_check_digits'],
    ['11.222.333/0001-82', 'invalid_check_digits'],
    ['12.ABC.345/01DE-36', 'invalid_check_digits'],
    ['111.111.111-11', 'repeated_digits'],
    ['00.000.000/0000-00', 'repeated_digits'],
    ['1234', 'invalid_format'],
    ['12.ABC.345/01DE-3X', 'invalid_format'],
  ])('recusa %s (%s)', (input, problem) => {
    expect(validateDocument(input)).toEqual({ ok: false, problem });
  });
});

describe('formatDocument', () => {
  it('formata CPF e CNPJ', () => {
    expect(formatDocument('52998224725')).toBe('529.982.247-25');
    expect(formatDocument('12ABC34501DE35')).toBe('12.ABC.345/01DE-35');
  });
});
