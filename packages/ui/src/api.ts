/**
 * Cliente HTTP das SPAs (painel do master e console): JSON, cookie de sessão, cabeçalho CSRF e
 * erros RFC 9457 viram `ApiError` com o problem completo.
 */
export interface Problem {
  type?: string;
  title: string;
  status: number;
  detail?: string;
  errors?: { path: string; message: string }[];
  required_permission?: string;
}

export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.detail ?? problem.title);
    this.problem = problem;
  }

  get status(): number {
    return this.problem.status;
  }

  /** Mensagem de um campo específico (erros 422). */
  fieldError(path: string): string | undefined {
    return this.problem.errors?.find((error) => error.path === path)?.message;
  }
}

export interface RequestOptions {
  /** Corpo já pronto (ex.: um arquivo CSV), enviado como está com o Content-Type informado. */
  raw?: { body: Blob | string; contentType: string };
}

export interface ApiClient {
  request<T>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  /** Baixa uma resposta como arquivo (usa os mesmos cabeçalhos das outras chamadas). */
  download(path: string, filename: string): Promise<void>;
  setCsrfToken(token: string | null): void;
  /** Cabeçalho enviado em todas as chamadas (ex.: o workspace atual); `null` remove. */
  setHeader(name: string, value: string | null): void;
}

async function problemFrom(response: Response): Promise<ApiError> {
  const text = await response.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const problem = (json ?? {}) as Partial<Problem>;
  return new ApiError({ ...problem, title: problem.title ?? response.statusText, status: response.status });
}

export function createApiClient(options: { csrfHeader: string }): ApiClient {
  let csrfToken: string | null = null;
  const extra = new Map<string, string>();
  const baseHeaders = (method: string): Record<string, string> => {
    const headers: Record<string, string> = { accept: 'application/json', ...Object.fromEntries(extra) };
    if (csrfToken && method !== 'GET') headers[options.csrfHeader] = csrfToken;
    return headers;
  };
  return {
    setCsrfToken(token) {
      csrfToken = token;
    },
    setHeader(name, value) {
      if (value === null) extra.delete(name);
      else extra.set(name, value);
    },
    async request<T>(method: string, path: string, body?: unknown, requestOptions?: RequestOptions): Promise<T> {
      const headers = baseHeaders(method);
      let payload: Blob | string | undefined;
      if (requestOptions?.raw) {
        headers['content-type'] = requestOptions.raw.contentType;
        payload = requestOptions.raw.body;
      } else if (body !== undefined) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        ...(payload !== undefined ? { body: payload } : {}),
      });
      if (!response.ok) throw await problemFrom(response);
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      return (text ? JSON.parse(text) : undefined) as T;
    },
    async download(path, filename) {
      const response = await fetch(path, { headers: baseHeaders('GET'), credentials: 'same-origin' });
      if (!response.ok) throw await problemFrom(response);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
    },
  };
}
