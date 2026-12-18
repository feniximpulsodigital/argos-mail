import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerSpaAndProblems } from './spa.ts';

async function build(webRoot?: string) {
  const app = Fastify();
  await registerSpaAndProblems(app, { webRoot, apiPrefixes: ['/v1/', '/internal/'] });
  app.get('/boom', () => {
    throw new Error('segredo interno que não pode vazar');
  });
  app.get('/bad', () => {
    throw Object.assign(new Error('campo x inválido'), { statusCode: 422 });
  });
  return app;
}

describe('registerSpaAndProblems', () => {
  it('serve o index.html nas rotas do navegador e 404 nas de API', async () => {
    const webRoot = mkdtempSync(join(tmpdir(), 'argos-web-'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Argos</title>');
    const app = await build(webRoot);

    const page = await app.inject({ method: 'GET', url: '/contatos/123' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<title>Argos</title>');

    for (const url of ['/v1/nao-existe', '/internal/health']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      expect(response.headers['content-type']).toContain('application/problem+json');
    }
    expect((await app.inject({ method: 'POST', url: '/contatos' })).statusCode).toBe(404);
    await app.close();
  });

  it('sem build, tudo que não existe é 404', async () => {
    const app = await build(join(tmpdir(), 'pasta-que-nao-existe'));
    expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
    await app.close();
  });

  it('não vaza detalhes de erro 500 e mantém o 4xx do erro de cliente', async () => {
    const app = await build();
    const boom = await app.inject({ method: 'GET', url: '/boom' });
    expect(boom.statusCode).toBe(500);
    expect(boom.body).not.toContain('segredo');
    expect(boom.json()).toMatchObject({ status: 500, title: 'Erro interno' });

    const bad = await app.inject({ method: 'GET', url: '/bad' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toMatchObject({ status: 422, detail: 'campo x inválido' });
    await app.close();
  });
});
