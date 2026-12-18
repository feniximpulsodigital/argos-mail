import type { FastifyServerOptions } from 'fastify';

/** Logs estruturados (pino) sem segredos: cabeçalhos sensíveis são mascarados. */
export function loggerOptions(level: string): FastifyServerOptions['logger'] {
  return {
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-argos-signature"]',
        'res.headers["set-cookie"]',
      ],
      censor: '[omitido]',
    },
  };
}
