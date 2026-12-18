import { fixedClock } from '@argos/shared/dates';
import { healthResponseSchema, INTERNAL_HEADERS, MemoryNonceStore, signRequest } from '@argos/shared/internal-api';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInternalApp } from './internal-app.ts';

const SECRET = 'segredo-interno-de-teste-com-32-caracteres';
const clock = fixedClock('2026-12-18T12:00:00Z');
let app: ReturnType<typeof buildInternalApp> | undefined;

function build(databaseOk = true) {
  app = buildInternalApp({
    version: '0.1.0-test',
    secrets: [SECRET],
    nonceStore: new MemoryNonceStore(() => clock.now()),
    checkDatabase: () =>
      Promise.resolve(
        databaseOk ? { ok: true, latencyMs: 0.5, sizeBytes: 1_000 } : { ok: false, latencyMs: null, sizeBytes: null },
      ),
    clock,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
});

const signedHealth = () =>
  signRequest(SECRET, { method: 'GET', pathWithQuery: '/internal/health' }, { now: clock.now() });

describe('API interna do engine', () => {
  it('responde /internal/health no formato do contrato quando assinada', async () => {
    const response = await build().inject({ method: 'GET', url: '/internal/health', headers: signedHealth() });
    expect(response.statusCode).toBe(200);
    const body = healthResponseSchema.parse(response.json());
    expect(body).toMatchObject({ status: 'ok', version: '0.1.0-test', database: { ok: true, size_bytes: 1_000 } });
  });

  it('informa status "down" quando o banco não responde', async () => {
    const response = await build(false).inject({ method: 'GET', url: '/internal/health', headers: signedHealth() });
    expect(response.json()).toMatchObject({ status: 'down', database: { ok: false } });
  });

  it('recusa requisição sem assinatura com 401 em problem+json', async () => {
    const response = await build().inject({ method: 'GET', url: '/internal/health' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('recusa replay da mesma requisição assinada', async () => {
    const instance = build();
    const headers = signedHealth();
    expect((await instance.inject({ method: 'GET', url: '/internal/health', headers })).statusCode).toBe(200);
    expect((await instance.inject({ method: 'GET', url: '/internal/health', headers })).statusCode).toBe(401);
  });

  it('confere o corpo bruto: corpo adulterado é recusado antes de chegar à rota', async () => {
    const instance = build();
    const body = JSON.stringify({ reason: 'teste' });
    const headers = signRequest(
      SECRET,
      { method: 'POST', pathWithQuery: '/internal/resume', body },
      { now: clock.now() },
    );
    const tampered = await instance.inject({
      method: 'POST',
      url: '/internal/resume',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify({ reason: 'outro' }),
    });
    expect(tampered.statusCode).toBe(401);

    // Com o corpo correto a assinatura passa; a rota ainda não existe nesta fase (404).
    const fresh = signRequest(
      SECRET,
      { method: 'POST', pathWithQuery: '/internal/resume', body },
      { now: clock.now() },
    );
    const valid = await instance.inject({
      method: 'POST',
      url: '/internal/resume',
      headers: { ...fresh, 'content-type': 'application/json' },
      payload: body,
    });
    expect(valid.statusCode).toBe(404);
  });

  it('recusa assinatura feita com outro segredo', async () => {
    const headers = signRequest(
      'outro-segredo-qualquer-com-mais-de-32-chars',
      {
        method: 'GET',
        pathWithQuery: '/internal/health',
      },
      { now: clock.now() },
    );
    const response = await build().inject({ method: 'GET', url: '/internal/health', headers });
    expect(response.statusCode).toBe(401);
    expect(headers[INTERNAL_HEADERS.signature]).toMatch(/^v1=/);
  });
});
