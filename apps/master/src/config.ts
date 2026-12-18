import { z } from 'zod';

const booleanFlag = z.stringbool({ truthy: ['true', '1', 'yes'], falsy: ['false', '0', 'no', ''] });

/** Configuração do master, lida das variáveis de ambiente (ver .env.example). */
const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    ARGOS_VERSION: z.string().default('0.0.0-dev'),
    /** Pasta com o build do painel (SPA). Vazio = não serve arquivos estáticos. */
    WEB_ROOT: z.string().optional(),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    /** Chave AES-256 (32 bytes em base64url) que cifra os segredos guardados no banco do master. */
    MASTER_ENCRYPTION_KEY: z.string().min(43),

    /** Cookie de sessão com `Secure`. Só desligue em desenvolvimento local sem HTTPS. */
    COOKIE_SECURE: booleanFlag.optional(),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(72).default(12),

    /** SMTP de saída do master (Mailpit em dev). */
    SMTP_URL: z.url({ protocol: /^smtps?$/ }).default('smtp://localhost:1025'),
    MAIL_FROM: z.string().default('Argos Mail <nao-responda@argosmail.com.br>'),

    /** Domínio-base dos silos: `<slug>.<SILO_BASE_DOMAIN>`. Em dev, `localhost` (Traefik local). */
    SILO_BASE_DOMAIN: z.string().default('argosmail.com.br'),
    SILO_PUBLIC_SCHEME: z.enum(['http', 'https']).default('https'),
    /** Imagem do engine usada em silos novos. */
    ENGINE_IMAGE: z.string().default('ghcr.io/feniximpulsodigital/argos-engine:latest'),
    /** URL pela qual os engines alcançam o master (heartbeat). */
    MASTER_INTERNAL_URL: z.url().default('http://host.docker.internal:4000'),
    /** Liga os workers (provisionamento, monitoramento) neste processo. */
    RUN_WORKERS: booleanFlag.default(true),
  })
  .transform((env) => ({ ...env, COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === 'production' }));

export type MasterConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MasterConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Configuração inválida do master:\n${problems}`);
  }
  return result.data;
}
