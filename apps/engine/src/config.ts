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

  /** Identidade do silo, definida pelo master no provisionamento. */
  TENANT_ID: z.uuid().optional(),
  TENANT_SLUG: z.string().optional(),
  /** URL pública do console (links de ativação nos emails). */
  PUBLIC_URL: z.url().default('http://localhost:3000'),
  /** URL do master para heartbeat e uso diário; vazio = não envia. */
  MASTER_URL: z.url().optional(),
  HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  /** Chave AES-256 do silo (32 bytes em base64url) que cifra segredos no banco do silo (ADR-0012). */
  SILO_ENCRYPTION_KEY: z.string().min(43),
  /**
   * SMTP dos emails de sistema (código de acesso, convite, confirmação de inscrição). Só para dev e
   * testes (Mailpit, `smtp://localhost:1025`); em produção o envio sai pelo SES da plataforma (Fase 5).
   * Vazio = não envia (o link de ativação continua indo pelo master).
   */
  SMTP_URL: z.url({ protocol: /^smtps?$/ }).optional(),
  MAIL_FROM: z.email().default('nao-responda@argosmail.com.br'),
  MAIL_FROM_NAME: z.string().default('Argos Mail'),
  /** Cookie de sessão com `Secure`. Só desligue em desenvolvimento local sem HTTPS. */
  COOKIE_SECURE: z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0', ''] }).optional(),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
});

export type EngineConfig = z.infer<typeof envSchema> & { COOKIE_SECURE: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Configuração inválida do engine:\n${problems}`);
  }
  return { ...result.data, COOKIE_SECURE: result.data.COOKIE_SECURE ?? result.data.NODE_ENV === 'production' };
}
