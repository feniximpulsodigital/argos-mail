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
    /**
     * SMTP dos emails de sistema dos silos (código de acesso, convites, double opt-in) até o SES da
     * Fase 5. Só dev/teste: `smtp://mailpit:1025` (os engines de dev ficam na rede `argos-dev`).
     */
    SILO_SMTP_URL: z.url({ protocol: /^smtps?$/ }).optional(),
    /** URL pela qual os engines alcançam o master (heartbeat). */
    MASTER_INTERNAL_URL: z.url().default('http://host.docker.internal:4000'),
    /** Liga os workers (provisionamento, monitoramento, cobrança) neste processo. */
    RUN_WORKERS: booleanFlag.default(true),

    /** URL pública do master (o webhook do Asaas chega em `<url>/webhooks/asaas`). */
    MASTER_PUBLIC_URL: z.url().default('http://localhost:4000'),
    /** Site de vendas (o Asaas volta para `<site>/pedido/` depois do pagamento). */
    SITE_URL: z.url().default('http://localhost:4321'),
    /** Origens do site aceitas no CORS da API pública, separadas por vírgula. */
    PUBLIC_SITE_ORIGINS: z
      .string()
      .default('http://localhost:4321')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    /** Segredo do Cloudflare Turnstile. Fora de produção, o padrão é o segredo de teste (sempre passa). */
    TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
    /** Base da API do Asaas sobrescrita (Asaas fake local). Proibida em produção. */
    ASAAS_BASE_URL: z.url().optional(),
    ASAAS_WEBHOOK_EMAIL: z.email().default('financeiro@argosmail.com.br'),
    ASAAS_USER_AGENT: z.string().min(1).default('ArgosMail/1.0'),
    /**
     * Envio (Fase 5): `fake` não chama a AWS e os silos enviam pelo SMTP de dev (Mailpit); `aws` cria
     * os recursos reais (SES/SNS/IAM). As credenciais do master vêm da cadeia padrão do SDK
     * (AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY ou papel da máquina).
     */
    SES_MODE: z.enum(['fake', 'aws']).default('fake'),
    AWS_REGION: z.string().min(1).default('sa-east-1'),
    AWS_ACCOUNT_ID: z
      .string()
      .regex(/^\d{12}$/)
      .optional(),
    /** DNS da plataforma na Cloudflare (zona de SILO_BASE_DOMAIN): token com DNS Edit e o id da zona. */
    /** Credencial de leitura do registry da imagem do engine (GHCR privado: usuário + token read:packages). */
    ENGINE_REGISTRY_USERNAME: z.string().min(1).optional(),
    ENGINE_REGISTRY_PASSWORD: z.string().min(1).optional(),
    PLATFORM_DNS_CLOUDFLARE_TOKEN: z.string().min(20).optional(),
    PLATFORM_DNS_CLOUDFLARE_ZONE_ID: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SES_MODE === 'aws' && !env.AWS_ACCOUNT_ID) {
      ctx.addIssue({ code: 'custom', path: ['AWS_ACCOUNT_ID'], message: 'obrigatório com SES_MODE=aws' });
    }
    if (env.NODE_ENV !== 'production') return;
    if (!env.TURNSTILE_SECRET_KEY) {
      ctx.addIssue({ code: 'custom', path: ['TURNSTILE_SECRET_KEY'], message: 'obrigatório em produção' });
    }
    if (env.ASAAS_BASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['ASAAS_BASE_URL'],
        message: 'proibido em produção (só para o Asaas fake)',
      });
    }
  })
  .transform((env) => ({
    ...env,
    COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === 'production',
    // Segredo de teste documentado pelo Cloudflare: aceita qualquer token (só fora de produção).
    TURNSTILE_SECRET_KEY: env.TURNSTILE_SECRET_KEY ?? '1x0000000000000000000000000000000AA',
  }));

export type MasterConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MasterConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Configuração inválida do master:\n${problems}`);
  }
  return result.data;
}
