import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPublicApp } from './public-app.ts';

describe('servidor público do engine', () => {
  it('responde /health sem depender do banco', async () => {
    const app = await buildPublicApp({ version: '0.1.0-test' });
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', version: '0.1.0-test' });
    await app.close();
  });

  it('não expõe /internal/* na porta pública', async () => {
    const app = await buildPublicApp({ version: '0.1.0-test' });
    const response = await app.inject({ method: 'GET', url: '/internal/health' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await app.close();
  });

  it('serve a SPA do console, com index.html nas rotas do navegador', async () => {
    const webRoot = mkdtempSync(join(tmpdir(), 'argos-web-'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Argos</title>');
    const app = await buildPublicApp({ version: '0.1.0-test', webRoot });

    const page = await app.inject({ method: 'GET', url: '/contatos/123' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<title>Argos</title>');

    const api = await app.inject({ method: 'GET', url: '/v1/nao-existe' });
    expect(api.statusCode).toBe(404);
    expect(api.headers['content-type']).toContain('application/problem+json');

    const internal = await app.inject({ method: 'GET', url: '/internal/health' });
    expect(internal.statusCode).toBe(404);
    await app.close();
  });
});
