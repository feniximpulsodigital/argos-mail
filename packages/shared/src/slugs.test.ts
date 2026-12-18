import { describe, expect, it } from 'vitest';
import { validateSlug } from './slugs.ts';

describe('validateSlug', () => {
  it('aceita e normaliza slugs válidos', () => {
    expect(validateSlug('  VanessaZuhl ')).toEqual({ ok: true, slug: 'vanessazuhl' });
    expect(validateSlug('loja-123')).toEqual({ ok: true, slug: 'loja-123' });
  });

  it.each([
    ['ab', 'too_short'],
    ['a'.repeat(33), 'too_long'],
    ['açaí', 'invalid_characters'],
    ['loja_1', 'invalid_characters'],
    ['-loja', 'invalid_hyphens'],
    ['loja-', 'invalid_hyphens'],
    ['xn--loja', 'invalid_hyphens'],
    ['master', 'reserved'],
    ['www', 'reserved'],
    ['suporte', 'reserved'],
    ['staging', 'reserved'],
  ])('recusa "%s" (%s)', (input, problem) => {
    expect(validateSlug(input)).toEqual({ ok: false, problem });
  });
});
