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
        // Se algum dia um corpo for registrado: tokens de terceiros e senhas nunca aparecem.
        '*.api_token',
        '*.api_key',
        '*.password',
      ],
      censor: '[omitido]',
    },
  };
}
