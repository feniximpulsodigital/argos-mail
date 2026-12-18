import { describe, expect, it } from 'vitest';
import { buildMasterApp } from './app.ts';
import { loadConfig } from './config.ts';

describe('servidor do master', () => {
  it('responde /health', async () => {
    const app = await buildMasterApp({ version: '0.1.0-test' });
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', version: '0.1.0-test' });
    await app.close();
  });

  it('responde 404 em problem+json para rotas de API inexistentes', async () => {
    const app = await buildMasterApp({ version: '0.1.0-test' });
    const response = await app.inject({ method: 'GET', url: '/api/nao-existe' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await app.close();
  });
});

describe('loadConfig', () => {
  it('usa a porta 4000 por padrão e recusa porta inválida', () => {
    expect(loadConfig({}).PORT).toBe(4000);
    expect(() => loadConfig({ PORT: '0' })).toThrow(/PORT/);
  });
});
