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
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'erro interno');
      return sendProblem(reply, { status: 500, title: 'Erro interno' });
    }
    return sendProblem(reply, { status, title: 'Requisição inválida', detail: error.message });
  });
}
