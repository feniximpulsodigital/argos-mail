import { MIN_SECRET_LENGTH } from '@argos/shared/internal-api';
import { z } from 'zod';

/**
 * Configuração do engine, lida das variáveis de ambiente (ver .env.example). O processo não
 * sobe se algo obrigatório estiver faltando ou inválido.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  /** Porta pública (atrás do Traefik): console, API /v1, páginas públicas. */
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  /** Porta da API interna; só existe na rede Docker do silo, nunca é roteada pelo Traefik. */
  INTERNAL_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  /** Segredos da API interna separados por vírgula: o atual primeiro e, durante uma rotação, o anterior. */
  INTERNAL_API_SECRETS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((secret) => secret.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().min(MIN_SECRET_LENGTH)).min(1).max(2)),
  ENGINE_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  ARGOS_VERSION: z.string().default('0.0.0-dev'),
  /** Pasta com o build do console (SPA). Vazio = não serve arquivos estáticos. */
  WEB_ROOT: z.string().optional(),
});

export type EngineConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Configuração inválida do engine:\n${problems}`);
  }
  return result.data;
}
