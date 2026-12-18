import { describe, expect, it } from 'vitest';
import {
  INTERNAL_HEADERS,
  MemoryNonceStore,
  signRequest,
  verifyRequest,
  type SignableRequest,
  type SignatureHeaders,
} from './signing.ts';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const OLD_SECRET = 'segredo-anterior-com-mais-de-32-caracteres';
const NOW = new Date('2026-12-18T12:00:00Z');

const request: SignableRequest = {
  method: 'PUT',
  pathWithQuery: '/internal/limits',
  body: JSON.stringify({ contacts: 3000 }),
};

function verify(
  headers: SignatureHeaders | Record<string, string>,
  overrides: Partial<SignableRequest> = {},
  options: { now?: Date; secrets?: string[]; store?: MemoryNonceStore } = {},
) {
  const now = options.now ?? NOW;
  return verifyRequest(
    { ...request, ...overrides, headers },
    {
      secrets: options.secrets ?? [SECRET],
      nonceStore: options.store ?? new MemoryNonceStore(() => now),
      now,
    },
  );
}

describe('assinatura da API interna', () => {
  it('aceita uma requisição assinada corretamente', async () => {
    const headers = signRequest(SECRET, request, { now: NOW });
    await expect(verify(headers)).resolves.toEqual({ ok: true });
  });

  it('aceita GET sem corpo e diferencia a query string', async () => {
    const get = { method: 'GET', pathWithQuery: '/internal/usage?from=2026-12-01&to=2026-12-31' };
    const headers = signRequest(SECRET, get, { now: NOW });
    await expect(verify(headers, { ...get, body: undefined })).resolves.toEqual({ ok: true });
    await expect(
      verify(headers, { ...get, pathWithQuery: '/internal/usage?from=2026-01-01&to=2026-12-31', body: undefined }),
    ).resolves.toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('recusa corpo adulterado', async () => {
    const headers = signRequest(SECRET, request, { now: NOW });
    await expect(verify(headers, { body: JSON.stringify({ contacts: 999_999 }) })).resolves.toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('recusa método ou caminho diferentes', async () => {
    const headers = signRequest(SECRET, request, { now: NOW });
    await expect(verify(headers, { method: 'POST' })).resolves.toMatchObject({ reason: 'invalid_signature' });
    await expect(verify(headers, { pathWithQuery: '/internal/suspend' })).resolves.toMatchObject({
      reason: 'invalid_signature',
    });
  });

  it('recusa segredo errado', async () => {
    const headers = signRequest('outro-segredo-qualquer-com-32-caracteres!', request, { now: NOW });
    await expect(verify(headers)).resolves.toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('aceita o segredo anterior durante uma rotação', async () => {
    const headers = signRequest(OLD_SECRET, request, { now: NOW });
    await expect(verify(headers, {}, { secrets: [SECRET, OLD_SECRET] })).resolves.toEqual({ ok: true });
  });

  it('recusa timestamp fora da janela de 5 minutos, nos dois sentidos', async () => {
    const old = signRequest(SECRET, request, { now: new Date(NOW.getTime() - 5 * 60_000 - 1) });
    const future = signRequest(SECRET, request, { now: new Date(NOW.getTime() + 5 * 60_000 + 1) });
    await expect(verify(old)).resolves.toEqual({ ok: false, reason: 'timestamp_out_of_window' });
    await expect(verify(future)).resolves.toEqual({ ok: false, reason: 'timestamp_out_of_window' });

    const edge = signRequest(SECRET, request, { now: new Date(NOW.getTime() - 5 * 60_000) });
    await expect(verify(edge)).resolves.toEqual({ ok: true });
  });

  it('recusa a repetição (replay) do mesmo nonce', async () => {
    const store = new MemoryNonceStore(() => NOW);
    const headers = signRequest(SECRET, request, { now: NOW });
    await expect(verify(headers, {}, { store })).resolves.toEqual({ ok: true });
    await expect(verify(headers, {}, { store })).resolves.toEqual({ ok: false, reason: 'replayed_nonce' });
  });

  it('não registra o nonce de uma requisição com assinatura inválida', async () => {
    const store = new MemoryNonceStore(() => NOW);
    const headers = signRequest(SECRET, request, { now: NOW });
    const forged = { ...headers, [INTERNAL_HEADERS.signature]: 'v1=' + '0'.repeat(64) };
    await expect(verify(forged, {}, { store })).resolves.toMatchObject({ reason: 'invalid_signature' });
    await expect(verify(headers, {}, { store })).resolves.toEqual({ ok: true });
  });

  it('recusa cabeçalhos ausentes ou malformados', async () => {
    const headers = signRequest(SECRET, request, { now: NOW });
    const { [INTERNAL_HEADERS.nonce]: _nonce, ...withoutNonce } = headers;
    await expect(verify(withoutNonce)).resolves.toEqual({ ok: false, reason: 'missing_headers' });
    await expect(verify({ ...headers, [INTERNAL_HEADERS.timestamp]: 'ontem' })).resolves.toEqual({
      ok: false,
      reason: 'invalid_timestamp',
    });
    await expect(verify({ ...headers, [INTERNAL_HEADERS.nonce]: 'curto' })).resolves.toEqual({
      ok: false,
      reason: 'invalid_nonce',
    });
  });

  it('exige segredos longos', () => {
    expect(() => signRequest('curto', request)).toThrow(/32 caracteres/);
  });
});
