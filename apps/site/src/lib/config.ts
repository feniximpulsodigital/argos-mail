/**
 * Configuração do site, lida no build (variáveis `PUBLIC_*` do Astro/Vite).
 *
 * - `PUBLIC_MASTER_API_URL`: API pública do master (`/public/*`). Produção: https://master.argosmail.com.br
 * - `PUBLIC_TURNSTILE_SITE_KEY`: chave do site no Cloudflare Turnstile. Sem ela, usa a chave de teste
 *   da Cloudflare, que sempre passa; o master de produção recusa esse token (exige a chave secreta real).
 */
const TURNSTILE_TEST_SITE_KEY = '1x00000000000000000000AA';

function filled(value: string | undefined): string | undefined {
  return value?.trim() ? value.trim() : undefined;
}

// Acesso estático (`import.meta.env.PUBLIC_X`): é o que o Vite substitui no build.
export const MASTER_API_URL = (filled(import.meta.env.PUBLIC_MASTER_API_URL) ?? 'http://localhost:4000').replace(
  /\/$/,
  '',
);
export const TURNSTILE_SITE_KEY = filled(import.meta.env.PUBLIC_TURNSTILE_SITE_KEY) ?? TURNSTILE_TEST_SITE_KEY;
export const CONTACT_EMAIL = 'contato@argosmail.com.br';
export const SILO_DOMAIN = 'argosmail.com.br';

/**
 * Dados da empresa nos textos legais. Preencha antes de publicar (os textos de termos, privacidade e
 * DPA são modelos e devem ser revisados por um advogado).
 */
export const LEGAL = {
  company: 'Argos Mail',
  document: 'CNPJ a preencher',
  address: 'Endereço a preencher',
  dpoEmail: 'privacidade@argosmail.com.br',
  updatedAt: '24 de dezembro de 2026',
};
