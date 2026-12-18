/**
 * CPF e CNPJ (cadastro de clientes e NFS-e). Inclui o **CNPJ alfanumérico** (IN RFB nº 2.229/2024,
 * emitido a partir de julho de 2026): 12 caracteres alfanuméricos + 2 dígitos verificadores numéricos,
 * calculados com o valor de cada caractere = código ASCII − 48.
 */

export type DocumentType = 'cpf' | 'cnpj';

export type DocumentValidation =
  | { ok: true; type: DocumentType; value: string }
  | { ok: false; problem: 'invalid_format' | 'invalid_check_digits' | 'repeated_digits' };

function charValue(char: string): number {
  return char.charCodeAt(0) - 48;
}

function checkDigit(body: string, weights: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum += charValue(body[i] ?? '0') * (weights[i] ?? 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

const CPF_WEIGHTS_1 = [10, 9, 8, 7, 6, 5, 4, 3, 2];
const CPF_WEIGHTS_2 = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS_1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS_2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

/** Remove pontuação e normaliza letras para maiúsculas. */
export function normalizeDocument(input: string): string {
  return input.replace(/[\s./-]/g, '').toUpperCase();
}

export function validateDocument(input: string): DocumentValidation {
  const value = normalizeDocument(input);

  if (/^\d{11}$/.test(value)) {
    if (/^(\d)\1{10}$/.test(value)) return { ok: false, problem: 'repeated_digits' };
    const d1 = checkDigit(value.slice(0, 9), CPF_WEIGHTS_1);
    const d2 = checkDigit(value.slice(0, 10), CPF_WEIGHTS_2);
    return value.endsWith(`${String(d1)}${String(d2)}`)
      ? { ok: true, type: 'cpf', value }
      : { ok: false, problem: 'invalid_check_digits' };
  }

  if (/^[0-9A-Z]{12}\d{2}$/.test(value)) {
    if (/^(\d)\1{13}$/.test(value)) return { ok: false, problem: 'repeated_digits' };
    const d1 = checkDigit(value.slice(0, 12), CNPJ_WEIGHTS_1);
    const d2 = checkDigit(value.slice(0, 13), CNPJ_WEIGHTS_2);
    return value.endsWith(`${String(d1)}${String(d2)}`)
      ? { ok: true, type: 'cnpj', value }
      : { ok: false, problem: 'invalid_check_digits' };
  }

  return { ok: false, problem: 'invalid_format' };
}

/** Formata para exibição: 000.000.000-00 ou 00.000.000/0000-00 (também alfanumérico). */
export function formatDocument(value: string): string {
  const v = normalizeDocument(value);
  if (v.length === 11) return `${v.slice(0, 3)}.${v.slice(3, 6)}.${v.slice(6, 9)}-${v.slice(9)}`;
  if (v.length === 14) return `${v.slice(0, 2)}.${v.slice(2, 5)}.${v.slice(5, 8)}/${v.slice(8, 12)}-${v.slice(12)}`;
  return v;
}
