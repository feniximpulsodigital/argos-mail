import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerSecurityHeaders } from './security-headers.ts';

describe('cabeçalhos de segurança', () => {
  it('aplica os cabeçalhos e respeita o que a rota já definiu', async () => {
    const app = Fastify();
    registerSecurityHeaders(app, { hsts: true });
    app.get('/', () => ({ ok: true }));
    app.get('/embed', async (_request, reply) => reply.header('x-frame-options', 'DENY').send('x'));
    const res = await app.inject({ url: '/' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    const embed = await app.inject({ url: '/embed' });
    expect(embed.headers['x-frame-options']).toBe('DENY');
    const notFound = await app.inject({ url: '/nada' });
    expect(notFound.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sem HTTPS não manda HSTS', async () => {
    const app = Fastify();
    registerSecurityHeaders(app, { hsts: false });
    app.get('/', () => 'ok');
    const res = await app.inject({ url: '/' });
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });
});
