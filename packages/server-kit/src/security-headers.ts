import type { FastifyInstance } from 'fastify';

export interface SecurityHeadersOptions {
  /** `Strict-Transport-Security` (só quando o app é servido por HTTPS). */
  hsts: boolean;
}

/** Cabeçalhos aplicados a toda resposta que ainda não os define (a rota pode sobrescrever). */
export function securityHeaders(options: SecurityHeadersOptions): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'SAMEORIGIN',
    // Política mínima: impede ser embutido por outros sites, troca de <base> e plugins. Scripts e estilos
    // não são restringidos aqui (o console e as páginas públicas usam só a própria origem e o Turnstile).
    'content-security-policy': "frame-ancestors 'self'; base-uri 'self'; object-src 'none'",
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    ...(options.hsts && { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }),
  };
}

export function registerSecurityHeaders(app: FastifyInstance, options: SecurityHeadersOptions): void {
  const headers = Object.entries(securityHeaders(options));
  app.addHook('onSend', async (_request, reply, payload) => {
    for (const [name, value] of headers) if (!reply.hasHeader(name)) reply.header(name, value);
    return payload;
  });
}
