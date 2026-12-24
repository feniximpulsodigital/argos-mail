import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Respostas de erro no formato RFC 9457 (ADR-0006). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export interface ProblemDetails {
  status: number;
  title: string;
  detail?: string;
  type?: string;
  [extension: string]: unknown;
}

export function sendProblem(reply: FastifyReply, problem: ProblemDetails): FastifyReply {
  return reply
    .status(problem.status)
    .type(PROBLEM_CONTENT_TYPE)
    .send({ type: 'about:blank', ...problem });
}

/**
 * Erro de domínio que vira uma resposta problem+json. Services lançam; o error handler responde.
 * Ex.: `throw new HttpProblem({ status: 409, title: 'Slug em uso' })`.
 */
export class HttpProblem extends Error {
  override readonly name = 'HttpProblem';
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails) {
    super(problem.detail ?? problem.title);
    this.problem = problem;
  }
}

export const problems = {
  badRequest: (detail: string) => new HttpProblem({ status: 400, title: 'Requisição inválida', detail }),
  unauthorized: (detail = 'Credencial ausente ou inválida') =>
    new HttpProblem({ status: 401, title: 'Não autenticado', detail }),
  forbidden: (requiredPermission: string, detail = 'Seu papel não permite esta ação') =>
    new HttpProblem({ status: 403, title: 'Sem permissão', detail, required_permission: requiredPermission }),
  notFound: (detail: string) => new HttpProblem({ status: 404, title: 'Não encontrado', detail }),
  conflict: (detail: string) => new HttpProblem({ status: 409, title: 'Conflito', detail }),
  unprocessable: (detail: string, errors?: ValidationIssue[]) =>
    new HttpProblem({ status: 422, title: 'Dados inválidos', detail, ...(errors ? { errors } : {}) }),
  tooManyRequests: (detail: string) => new HttpProblem({ status: 429, title: 'Muitas tentativas', detail }),
  /** Conta suspensa por falta de pagamento (seção 4.4). */
  paymentRequired: (detail: string) => new HttpProblem({ status: 402, title: 'Pagamento pendente', detail }),
  /** Dependência externa fora do ar (Asaas, por exemplo); o cliente pode tentar de novo. */
  serviceUnavailable: (detail: string) => new HttpProblem({ status: 503, title: 'Serviço indisponível', detail }),
  /** Limite rígido do plano (excedente desligado): a ação passaria do limite contratado. */
  planLimit: (resource: string, detail: string, limit: number) =>
    new HttpProblem({
      status: 422,
      type: 'https://argosmail.com.br/problemas/limite-do-plano',
      title: 'Limite do plano atingido',
      detail,
      resource,
      limit,
    }),
};

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Reconhece um ZodError sem depender do Zod (o server-kit não o importa). */
function zodIssues(error: unknown): ValidationIssue[] | null {
  if (!(error instanceof Error) || error.name !== 'ZodError') return null;
  const issues = (error as Error & { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return null;
  return issues.map((issue: { path?: PropertyKey[]; message?: string }) => ({
    path: (issue.path ?? []).map(String).join('.'),
    message: issue.message ?? 'inválido',
  }));
}

export function sendNotFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendProblem(reply, { status: 404, title: 'Não encontrado', detail: `${request.method} ${request.url}` });
}

/**
 * Erros de validação e de cliente viram 4xx; só falhas reais do servidor viram 500, sem vazar detalhes.
 * @param notFound handler de rota inexistente (padrão: 404 em problem+json).
 */
export function registerProblemHandlers(
  app: FastifyInstance,
  notFound: (request: FastifyRequest, reply: FastifyReply) => FastifyReply = sendNotFound,
): void {
  app.setNotFoundHandler(notFound);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof HttpProblem) return sendProblem(reply, error.problem);
    const issues = zodIssues(error);
    if (issues) {
      return sendProblem(reply, {
        status: 422,
        title: 'Dados inválidos',
        detail: 'Confira os campos.',
        errors: issues,
      });
    }
    if (error.code === 'FST_ERR_RATE_LIMIT' || error.statusCode === 429) {
      return sendProblem(reply, { status: 429, title: 'Muitas tentativas', detail: error.message });
    }
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'erro interno');
      return sendProblem(reply, { status: 500, title: 'Erro interno' });
    }
    return sendProblem(reply, { status, title: 'Requisição inválida', detail: error.message });
  });
}
