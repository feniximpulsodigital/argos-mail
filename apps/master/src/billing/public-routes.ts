/**
 * API pública do master para o site de vendas (seção 3.10) e o webhook do Asaas (seção 4.3). Expõe
 * só o necessário: planos públicos, disponibilidade de subdomínio, CEP, checkout e o andamento do
 * pedido (com o token do comprador). CORS só para as origens do site.
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PlansService } from '../plans/service.ts';
import type { TenantsService } from '../tenants/service.ts';
import { checkoutSchema, type CheckoutService } from './checkout.ts';
import type { BillingEvents } from './events.ts';

export interface PublicRoutesDeps {
  plans: PlansService;
  tenants: TenantsService;
  checkout: CheckoutService;
  events: BillingEvents;
  /** Origens do site autorizadas no CORS (ex.: https://argosmail.com.br). */
  allowedOrigins: readonly string[];
  /** Checkouts por minuto e por IP (padrão 5). */
  checkoutPerMinute?: number;
  fetch?: typeof fetch;
}

const viaCepSchema = z.object({
  cep: z.string(),
  logradouro: z.string(),
  complemento: z.string().optional(),
  bairro: z.string(),
  localidade: z.string(),
  uf: z.string(),
  erro: z.unknown().optional(),
});

function applyCors(request: FastifyRequest, reply: FastifyReply, allowed: readonly string[]): void {
  const origin = request.headers.origin;
  if (!origin || !allowed.includes(origin)) return;
  void reply.header('access-control-allow-origin', origin);
  void reply.header('vary', 'Origin');
  void reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
  void reply.header('access-control-allow-headers', 'content-type');
  void reply.header('access-control-max-age', '600');
}

export async function registerPublicRoutes(app: FastifyInstance, deps: PublicRoutesDeps): Promise<void> {
  const fetchImpl = deps.fetch ?? fetch;
  const cepCache = new Map<string, { at: number; value: unknown }>();

  await app.register((scope, _options, done) => {
    scope.addHook('onRequest', async (request, reply) => {
      applyCors(request, reply, deps.allowedOrigins);
      if (request.method === 'OPTIONS') await reply.status(204).send();
    });
    scope.options('/public/*', async (_request, reply) => reply.status(204).send());

    scope.get('/public/plans', async () => {
      const list = await deps.plans.list();
      return {
        data: list
          .filter((plan) => plan.visibility === 'public')
          .map((plan) => ({
            id: plan.id,
            slug: plan.slug,
            name: plan.name,
            description: plan.description,
            benefits: plan.benefits,
            highlighted: plan.highlighted,
            trial_days: plan.trialDays,
            monthly_cents: plan.price.monthlyCents,
            yearly_cents: plan.price.yearlyCents,
            limits: plan.limits,
            features: plan.features,
            overage: plan.overage.enabled
              ? {
                  per_thousand_emails_cents: plan.overage.per_thousand_emails_cents,
                  per_thousand_contacts_cents: plan.overage.per_thousand_contacts_cents,
                }
              : null,
          })),
      };
    });

    scope.get(
      '/public/slug-availability',
      { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
      async (request) => {
        const { slug } = z.object({ slug: z.string().max(64) }).parse(request.query);
        return deps.tenants.checkSlug(slug.trim().toLowerCase());
      },
    );

    scope.get(
      '/public/postal-codes/:cep',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request) => {
        const { cep } = z
          .object({
            cep: z
              .string()
              .transform((v) => v.replace(/\D/g, ''))
              .pipe(z.string().length(8)),
          })
          .parse(request.params);
        const cached = cepCache.get(cep);
        if (cached && Date.now() - cached.at < 86_400_000) return cached.value;
        let body: z.infer<typeof viaCepSchema>;
        try {
          const response = await fetchImpl(`https://viacep.com.br/ws/${cep}/json/`, {
            signal: AbortSignal.timeout(5_000),
          });
          if (!response.ok) throw problems.notFound('CEP não encontrado.');
          body = viaCepSchema.parse(await response.json());
        } catch (error) {
          if (error instanceof Error && error.name === 'HttpProblem') throw error;
          throw problems.serviceUnavailable('Consulta de CEP indisponível; preencha o endereço manualmente.');
        }
        if (body.erro !== undefined) throw problems.notFound('CEP não encontrado.');
        const value = {
          postal_code: cep,
          street: body.logradouro,
          district: body.bairro,
          city: body.localidade,
          state: body.uf,
        };
        if (cepCache.size > 5_000) cepCache.clear();
        cepCache.set(cep, { at: Date.now(), value });
        return value;
      },
    );

    scope.post(
      '/public/checkout',
      { config: { rateLimit: { max: deps.checkoutPerMinute ?? 5, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const input = checkoutSchema.parse(request.body);
        const result = await deps.checkout.start(input, request.ip);
        return reply.status(201).send(result);
      },
    );

    scope.get(
      '/public/orders/:id',
      { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
      async (request) => {
        const { id } = z.object({ id: z.uuid() }).parse(request.params);
        const { token } = z.object({ token: z.string().min(10).max(200) }).parse(request.query);
        return deps.checkout.status(id, token);
      },
    );

    // Webhook do Asaas: 200 na hora; processamento na fila. Corpo inválido também recebe 200 (com
    // aviso no log) para a fila do Asaas não ser interrompida por um evento que nunca vamos aceitar.
    scope.post('/webhooks/asaas', async (request, reply) => {
      const tokenHeader = request.headers['asaas-access-token'];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      const result = await deps.events.ingest(token, request.body);
      if (!result.ok && result.reason === 'unauthorized') {
        request.log.warn('webhook do Asaas com token inválido');
        throw problems.unauthorized('Token inválido.');
      }
      if (!result.ok) {
        request.log.warn('webhook do Asaas com corpo inesperado; ignorado');
        return reply.status(200).send({ received: false });
      }
      return reply.status(200).send({ received: true, duplicate: result.duplicate });
    });

    done();
  });
}
