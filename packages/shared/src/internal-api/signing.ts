/**
 * Assinatura das requisições da API interna master ↔ engine (ADR-0005).
 *
 * Texto assinado (uma linha por campo):
 *   v1
 *   MÉTODO
 *   caminho com query string
 *   timestamp (Unix ms)
 *   nonce
 *   SHA-256 hex do corpo bruto
 *
 * Cabeçalho de assinatura: `v1=<HMAC-SHA256 hex>`. O receptor aceita no máximo 5 minutos de
 * diferença de relógio, compara em tempo constante e rejeita nonce repetido.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const INTERNAL_HEADERS = {
  timestamp: 'x-argos-timestamp',
  nonce: 'x-argos-nonce',
  signature: 'x-argos-signature',
  version: 'x-argos-internal-version',
} as const;

export const SIGNATURE_SCHEME = 'v1';
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_SECRET_LENGTH = 32;

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export type RequestBody = string | Uint8Array;

export interface SignableRequest {
  method: string;
  /** Caminho com query string, exatamente como enviado (ex.: `/internal/usage?from=2026-12-01&to=2026-12-31`). */
  pathWithQuery: string;
  body?: RequestBody | undefined;
}

export type SignatureHeaders = {
  [INTERNAL_HEADERS.timestamp]: string;
  [INTERNAL_HEADERS.nonce]: string;
  [INTERNAL_HEADERS.signature]: string;
};

/** Guarda nonces já vistos até expirarem. `remember` devolve `false` se o nonce já existia. */
export interface NonceStore {
  remember(nonce: string, expiresAt: Date): Promise<boolean>;
}

export type VerificationFailure =
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'timestamp_out_of_window'
  | 'invalid_nonce'
  | 'invalid_signature'
  | 'replayed_nonce';

export type VerificationResult = { ok: true } | { ok: false; reason: VerificationFailure };

function assertSecret(secret: string): void {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`segredo da API interna precisa ter ao menos ${String(MIN_SECRET_LENGTH)} caracteres`);
  }
}

function sha256Hex(body: RequestBody | undefined): string {
  return createHash('sha256')
    .update(body ?? '')
    .digest('hex');
}

export function canonicalString(request: SignableRequest, timestamp: string, nonce: string): string {
  return [
    SIGNATURE_SCHEME,
    request.method.toUpperCase(),
    request.pathWithQuery,
    timestamp,
    nonce,
    sha256Hex(request.body),
  ].join('\n');
}

function computeSignature(secret: string, canonical: string): string {
  return `${SIGNATURE_SCHEME}=${createHmac('sha256', secret).update(canonical).digest('hex')}`;
}

export function generateNonce(): string {
  return randomBytes(18).toString('base64url');
}

export interface SignOptions {
  now?: Date;
  nonce?: string;
}

/** Gera os cabeçalhos de assinatura para uma requisição. */
export function signRequest(secret: string, request: SignableRequest, options: SignOptions = {}): SignatureHeaders {
  assertSecret(secret);
  const timestamp = String((options.now ?? new Date()).getTime());
  const nonce = options.nonce ?? generateNonce();
  return {
    [INTERNAL_HEADERS.timestamp]: timestamp,
    [INTERNAL_HEADERS.nonce]: nonce,
    [INTERNAL_HEADERS.signature]: computeSignature(secret, canonicalString(request, timestamp, nonce)),
  };
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export interface VerifyOptions {
  /** Segredos aceitos: o atual primeiro e, durante uma rotação, o anterior. */
  secrets: readonly string[];
  nonceStore: NonceStore;
  now?: Date;
  maxSkewMs?: number;
}

/**
 * Verifica uma requisição assinada. A ordem importa: o nonce só é registrado depois que a
 * assinatura foi validada, para que terceiros não consigam "queimar" nonces alheios.
 */
export async function verifyRequest(
  request: SignableRequest & { headers: Readonly<Record<string, string | string[] | undefined>> },
  options: VerifyOptions,
): Promise<VerificationResult> {
  if (options.secrets.length === 0) throw new Error('nenhum segredo configurado para a API interna');
  options.secrets.forEach(assertSecret);

  const timestamp = headerValue(request.headers, INTERNAL_HEADERS.timestamp);
  const nonce = headerValue(request.headers, INTERNAL_HEADERS.nonce);
  const signature = headerValue(request.headers, INTERNAL_HEADERS.signature);
  if (!timestamp || !nonce || !signature) return { ok: false, reason: 'missing_headers' };

  if (!/^\d{1,16}$/.test(timestamp)) return { ok: false, reason: 'invalid_timestamp' };
  const now = (options.now ?? new Date()).getTime();
  const maxSkew = options.maxSkewMs ?? MAX_CLOCK_SKEW_MS;
  const sentAt = Number(timestamp);
  if (Math.abs(now - sentAt) > maxSkew) return { ok: false, reason: 'timestamp_out_of_window' };

  if (!NONCE_PATTERN.test(nonce)) return { ok: false, reason: 'invalid_nonce' };

  const canonical = canonicalString(request, timestamp, nonce);
  const matches = options.secrets.some((secret) => constantTimeEquals(computeSignature(secret, canonical), signature));
  if (!matches) return { ok: false, reason: 'invalid_signature' };

  // O nonce precisa ser lembrado enquanto a requisição ainda poderia ser aceita.
  const fresh = await options.nonceStore.remember(nonce, new Date(Math.max(now, sentAt) + maxSkew));
  if (!fresh) return { ok: false, reason: 'replayed_nonce' };

  return { ok: true };
}

/** Implementação em memória, para testes e para um processo único. */
export class MemoryNonceStore implements NonceStore {
  readonly #seen = new Map<string, number>();
  readonly #clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.#clock = clock;
  }

  remember(nonce: string, expiresAt: Date): Promise<boolean> {
    const now = this.#clock().getTime();
    for (const [key, expiry] of this.#seen) {
      if (expiry <= now) this.#seen.delete(key);
    }
    if (this.#seen.has(nonce)) return Promise.resolve(false);
    this.#seen.set(nonce, expiresAt.getTime());
    return Promise.resolve(true);
  }
}
