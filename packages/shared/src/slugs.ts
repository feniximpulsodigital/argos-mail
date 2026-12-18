/**
 * Subdomínio de cada cliente: `<slug>.argosmail.com.br` (seção 1.1 da especificação).
 */

/** Slugs que nenhum cliente pode usar (seção 1.1), mais alguns nomes técnicos da plataforma. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // lista da especificação
  'www',
  'master',
  'admin',
  'api',
  'app',
  'mail',
  'status',
  'docs',
  'blog',
  'suporte',
  'help',
  'mcp',
  't',
  'cdn',
  'static',
  'staging',
  // nomes técnicos da plataforma
  'argos',
  'argosmail',
  'platform',
  'internal',
  'envio',
  'smtp',
  'imap',
  'pop',
  'ftp',
  'webmail',
  'localhost',
]);

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 32;

export type SlugProblem = 'too_short' | 'too_long' | 'invalid_characters' | 'invalid_hyphens' | 'reserved';

export type SlugValidation = { ok: true; slug: string } | { ok: false; problem: SlugProblem };

/**
 * Normaliza (trim + minúsculas) e valida um slug: letras minúsculas sem acento, números e hífen,
 * sem hífen no começo, no fim ou repetido, e fora da lista reservada.
 */
export function validateSlug(input: string): SlugValidation {
  const slug = input.trim().toLowerCase();
  if (slug.length < SLUG_MIN_LENGTH) return { ok: false, problem: 'too_short' };
  if (slug.length > SLUG_MAX_LENGTH) return { ok: false, problem: 'too_long' };
  if (!/^[a-z0-9-]+$/.test(slug)) return { ok: false, problem: 'invalid_characters' };
  if (slug.startsWith('-') || slug.endsWith('-') || slug.includes('--')) {
    return { ok: false, problem: 'invalid_hyphens' };
  }
  if (RESERVED_SLUGS.has(slug)) return { ok: false, problem: 'reserved' };
  return { ok: true, slug };
}
