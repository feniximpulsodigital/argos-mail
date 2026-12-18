import { z } from 'zod';

/** Configuração do master, lida das variáveis de ambiente (ver .env.example). Cresce na Fase 2. */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  ARGOS_VERSION: z.string().default('0.0.0-dev'),
  /** Pasta com o build do painel (SPA). Vazio = não serve arquivos estáticos. */
  WEB_ROOT: z.string().optional(),
});

export type MasterConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MasterConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Configuração inválida do master:\n${problems}`);
  }
  return result.data;
}
