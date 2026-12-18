import { describe, expect, it } from 'vitest';
import { isUuid, uuidv7, uuidv7Timestamp } from './ids.ts';

describe('uuidv7', () => {
  it('tem formato, versão 7 e variante RFC', () => {
    const id = uuidv7();
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(id[19]);
  });

  it('grava o instante de criação', () => {
    const now = Date.UTC(2030, 0, 1); // à frente do relógio real: o gerador nunca volta no tempo
    expect(uuidv7Timestamp(uuidv7(now + 10_000))).toBe(now + 10_000);
  });

  it('fica em ordem mesmo no mesmo milissegundo', () => {
    const now = Date.UTC(2031, 0, 1);
    const ids = Array.from({ length: 5_000 }, () => uuidv7(now));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('não volta no tempo se o relógio recuar', () => {
    const a = uuidv7(Date.UTC(2032, 0, 1));
    const b = uuidv7(Date.UTC(2031, 6, 1));
    expect(b > a).toBe(true);
  });
});
