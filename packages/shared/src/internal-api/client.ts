/**
 * Cliente da API interna (ADR-0005): assina cada requisição com HMAC e valida a resposta com o
 * schema Zod do contrato. Usado pelo master (→ engine) e pelo engine (→ master).
 */
import type { z } from 'zod';
import { signRequest } from './signing.ts';

export class InternalApiError extends Error {
  override readonly name = 'InternalApiError';
  readonly status: number | null;
  readonly body: string;

  constructor(message: string, status: number | null, body = '') {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export interface InternalCall<S extends z.ZodType> {
  baseUrl: string;
  secret: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  response: S;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function callInternal<S extends z.ZodType>(call: InternalCall<S>): Promise<z.infer<S>> {
  const query = call.query ? `?${new URLSearchParams(call.query).toString()}` : '';
  const pathWithQuery = `${call.path}${query}`;
  const body = call.body === undefined ? undefined : JSON.stringify(call.body);
  const headers = signRequest(call.secret, {
    method: call.method,
    pathWithQuery,
    ...(body !== undefined ? { body } : {}),
  });

  let response: Response;
  try {
    response = await (call.fetch ?? fetch)(`${call.baseUrl.replace(/\/+$/, '')}${pathWithQuery}`, {
      method: call.method,
      headers: {
        ...headers,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(call.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new InternalApiError(`${call.method} ${call.path} falhou: ${(error as Error).message}`, null);
  }

  const text = await response.text();
  if (!response.ok) {
    throw new InternalApiError(
      `${call.method} ${call.path} respondeu ${String(response.status)}`,
      response.status,
      text.slice(0, 1000),
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new InternalApiError(
      `${call.method} ${call.path} devolveu algo que não é JSON`,
      response.status,
      text.slice(0, 200),
    );
  }
  const parsed = call.response.safeParse(json);
  if (!parsed.success) {
    throw new InternalApiError(
      `${call.method} ${call.path} devolveu um formato fora do contrato`,
      response.status,
      text.slice(0, 500),
    );
  }
  return parsed.data;
}
