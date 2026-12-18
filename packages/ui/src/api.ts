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

export interface ApiClient {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  setCsrfToken(token: string | null): void;
}

export function createApiClient(options: { csrfHeader: string }): ApiClient {
  let csrfToken: string | null = null;
  return {
    setCsrfToken(token) {
      csrfToken = token;
    },
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (csrfToken && method !== 'GET') headers[options.csrfHeader] = csrfToken;
      const response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      const json: unknown = text ? JSON.parse(text) : undefined;
      if (!response.ok) {
        const problem = (json ?? {}) as Partial<Problem>;
        throw new ApiError({ ...problem, title: problem.title ?? response.statusText, status: response.status });
      }
      return json as T;
    },
  };
}
