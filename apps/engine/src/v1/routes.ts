/**
 * API pública `/v1` (seção 5.1): REST por recurso, JSON em snake_case, paginação por cursor, erros
 * RFC 9457. Autenticação por chave de API (`Authorization: Bearer`) ou pela sessão do console com o
 * workspace no cabeçalho `X-Argos-Workspace`. As rotas são finas: validam e chamam o service.
 */
import { problems } from '@argos/server-kit';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { apiKeyInputSchema } from '../api-keys/service.ts';
import { registerIntelligenceV1 } from '../automations/routes.ts';
import { registerBroadcastsV1 } from '../broadcasts/routes.ts';
import { registerWebhooksV1 } from '../webhooks/routes.ts';
import { registerFilesV1 } from '../files/routes.ts';
import { retentionInputSchema } from '../retention/service.ts';
import { fieldInputSchema } from '../contacts/fields.ts';
import { importMappingSchema, MAX_IMPORT_BYTES } from '../contacts/imports.ts';
import {
  contactBatchSchema,
  contactInputSchema,
  contactQuerySchema,
  contactUpdateSchema,
} from '../contacts/service.ts';
import type { Services } from '../context.ts';
import { v1Actor } from '../http/actor.ts';
import { listInputSchema, listUpdateSchema, membersQuerySchema, subscribeSchema } from '../lists/service.ts';
import { messageQuerySchema } from '../messages/service.ts';
import { cloudflareSetupSchema, dnsInstructionsSchema, domainInputSchema } from '../sending/domains.ts';
import { senderInputSchema, senderUpdateSchema } from '../sending/senders.ts';
import { previewSchema, templateInputSchema, templateQuerySchema, templateUpdateSchema } from '../templates/service.ts';
import {
  notificationInputSchema,
  notificationUpdateSchema,
  templateTestSchema,
  transactionalSendSchema,
} from '../transactional/service.ts';

const idParams = z.object({ id: z.uuid() });
const pageQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function registerV1Routes(app: FastifyInstance, services: Services, perMinute = 600): void {
  const actor = (request: Parameters<typeof v1Actor>[1]) => v1Actor(services, request);
  const { contacts, lists, fields, imports, apiKeys } = services;

  // Limite por credencial: a chave de API (ou o cookie da sessão); sem nenhuma, o IP.
  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/v1/')) return;
    route.config = {
      ...route.config,
      rateLimit: {
        max: perMinute,
        timeWindow: '1 minute',
        keyGenerator: (request) => {
          const auth = request.headers.authorization;
          if (typeof auth === 'string') return `key:${auth.slice(-24)}`;
          const cookie = request.cookies['argos_session'];
          return cookie ? `session:${cookie.slice(-24)}` : `ip:${request.ip}`;
        },
      },
    };
  });

  app.addContentTypeParser(
    ['text/csv', 'application/csv', 'application/octet-stream'],
    { parseAs: 'buffer', bodyLimit: MAX_IMPORT_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );

  // --- Envio: domínios, remetentes, templates, transacional, mensagens ----------------------
  registerSendingV1(app, services, actor);
  registerBroadcastsV1(app, services, actor);
  registerIntelligenceV1(app, services, actor);
  registerWebhooksV1(app, services, actor);
  registerFilesV1(app, services, actor);

  // --- Workspace atual -----------------------------------------------------------------------

  app.get('/v1/workspace/retention', async (request) => services.retention.get(await actor(request)));
  app.put('/v1/workspace/retention', async (request) =>
    services.retention.update(await actor(request), retentionInputSchema.parse(request.body)),
  );

  app.get('/v1/workspace', async (request) => {
    const a = await actor(request);
    const row = await services.workspaces.get(a.workspaceId ?? '');
    return { id: row.id, name: row.name };
  });

  // --- Contatos ------------------------------------------------------------------------------

  app.get('/v1/contacts', async (request) =>
    contacts.list(await actor(request), contactQuerySchema.parse(request.query)),
  );

  app.post('/v1/contacts', async (request, reply) => {
    const created = await contacts.create(await actor(request), contactInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  /** Lote: cria ou atualiza até 1000 contatos; o resultado vem item a item. */
  app.post('/v1/contact-batches', async (request) =>
    contacts.upsertBatch(await actor(request), contactBatchSchema.parse(request.body)),
  );

  app.get('/v1/contacts/:id', async (request) => contacts.get(await actor(request), idParams.parse(request.params).id));

  app.patch('/v1/contacts/:id', async (request) =>
    contacts.update(await actor(request), idParams.parse(request.params).id, contactUpdateSchema.parse(request.body)),
  );

  app.delete('/v1/contacts/:id', async (request, reply) => {
    await contacts.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  app.get('/v1/contacts/:id/timeline', async (request) =>
    contacts.timeline(await actor(request), idParams.parse(request.params).id, pageQuery.parse(request.query)),
  );

  /** Exportação dos dados de um contato (LGPD); aberta mesmo com a conta suspensa. */
  app.get('/v1/contacts/:id/export', async (request, reply) => {
    const data = await contacts.exportContact(await actor(request), idParams.parse(request.params).id);
    return reply.header('content-disposition', `attachment; filename="contato-${data.contact.id}.json"`).send(data);
  });

  // --- Campos personalizados -----------------------------------------------------------------

  app.get('/v1/custom-fields', async (request) => ({ data: await fields.list(await actor(request)) }));

  app.post('/v1/custom-fields', async (request, reply) => {
    const created = await fields.create(await actor(request), fieldInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.delete('/v1/custom-fields/:id', async (request, reply) => {
    await fields.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  // --- Importação CSV ------------------------------------------------------------------------

  /** Corpo = o arquivo CSV (`Content-Type: text/csv`); nome em `?filename=`. */
  app.post('/v1/contact-imports', { bodyLimit: MAX_IMPORT_BYTES }, async (request, reply) => {
    const a = await actor(request);
    if (!Buffer.isBuffer(request.body))
      throw problems.unprocessable('Envie o arquivo CSV no corpo, com Content-Type: text/csv.');
    const { filename } = z.object({ filename: z.string().max(200).default('contatos.csv') }).parse(request.query);
    const created = await imports.upload(a, filename, request.body);
    return reply.status(201).send(created);
  });

  app.get('/v1/contact-imports', async (request) => ({ data: await imports.list(await actor(request)) }));

  app.get('/v1/contact-imports/:id', async (request) =>
    imports.get(await actor(request), idParams.parse(request.params).id),
  );

  /** Define o mapeamento das colunas; a importação entra na fila. */
  app.put('/v1/contact-imports/:id/mapping', async (request, reply) => {
    const started = await imports.start(
      await actor(request),
      idParams.parse(request.params).id,
      importMappingSchema.parse(request.body),
    );
    return reply.status(202).send(started);
  });

  // --- Listas e inscrições -------------------------------------------------------------------

  app.get('/v1/lists', async (request) => ({ data: await lists.list(await actor(request)) }));

  app.post('/v1/lists', async (request, reply) => {
    const created = await lists.create(await actor(request), listInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.get('/v1/lists/:id', async (request) => lists.get(await actor(request), idParams.parse(request.params).id));

  app.patch('/v1/lists/:id', async (request) =>
    lists.update(await actor(request), idParams.parse(request.params).id, listUpdateSchema.parse(request.body)),
  );

  app.delete('/v1/lists/:id', async (request, reply) => {
    await lists.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  app.get('/v1/lists/:id/subscriptions', async (request) =>
    lists.members(await actor(request), idParams.parse(request.params).id, membersQuerySchema.parse(request.query)),
  );

  app.post('/v1/lists/:id/subscriptions', async (request, reply) => {
    const result = await lists.subscribe(
      await actor(request),
      idParams.parse(request.params).id,
      subscribeSchema.parse(request.body),
    );
    return reply.status(201).send(result);
  });

  app.delete('/v1/lists/:id/subscriptions/:contactId', async (request, reply) => {
    const params = z.object({ id: z.uuid(), contactId: z.uuid() }).parse(request.params);
    await lists.unsubscribe(await actor(request), params.id, params.contactId);
    return reply.status(204).send();
  });

  // --- Chaves de API -------------------------------------------------------------------------

  app.get('/v1/api-keys', async (request) => ({ data: await apiKeys.list(await actor(request)) }));

  app.post('/v1/api-keys', async (request, reply) => {
    const created = await apiKeys.create(await actor(request), apiKeyInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.delete('/v1/api-keys/:id', async (request, reply) => {
    await apiKeys.revoke(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  // --- Audit log do workspace ----------------------------------------------------------------

  app.get('/v1/audit-log', async (request) => {
    const a = await actor(request);
    const query = pageQuery.parse(request.query);
    return services.audit.list(a, { workspaceId: a.workspaceId, cursor: query.cursor, limit: query.limit });
  });
}

/** Corpo grande só no envio transacional (anexos até 10 MB em base64). */
const SEND_BODY_LIMIT = 15 * 1024 * 1024;

function registerSendingV1(
  app: FastifyInstance,
  services: Services,
  actor: (request: Parameters<typeof v1Actor>[1]) => ReturnType<typeof v1Actor>,
): void {
  const { domains, senders, templates, transactional, messages, sendingHealth } = services;

  app.get('/v1/sending-domains', async (request) => ({ data: await domains.list(await actor(request)) }));
  app.post('/v1/sending-domains', async (request, reply) => {
    const created = await domains.create(await actor(request), domainInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/sending-domains/:id', async (request) =>
    domains.get(await actor(request), idParams.parse(request.params).id),
  );
  /** Verifica agora (além da verificação automática a cada poucos minutos). */
  app.post('/v1/sending-domains/:id/verifications', async (request) =>
    domains.checkNow(await actor(request), idParams.parse(request.params).id),
  );
  /** "Enviar instruções para meu técnico": manda os registros por email. */
  app.post('/v1/sending-domains/:id/dns-instructions', async (request, reply) => {
    await domains.sendInstructions(
      await actor(request),
      idParams.parse(request.params).id,
      dnsInstructionsSchema.parse(request.body),
    );
    return reply.status(202).send({ ok: true });
  });
  /** "Configurar automaticamente": cria os registros na Cloudflare com o token do cliente (não é gravado). */
  app.post('/v1/sending-domains/:id/cloudflare-setups', async (request) =>
    domains.configureCloudflare(
      await actor(request),
      idParams.parse(request.params).id,
      cloudflareSetupSchema.parse(request.body),
    ),
  );
  app.delete('/v1/sending-domains/:id', async (request, reply) => {
    await domains.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  app.get('/v1/senders', async (request) => ({ data: await senders.list(await actor(request)) }));
  app.post('/v1/senders', async (request, reply) => {
    const created = await senders.create(await actor(request), senderInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.patch('/v1/senders/:id', async (request) =>
    senders.update(await actor(request), idParams.parse(request.params).id, senderUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/senders/:id', async (request, reply) => {
    await senders.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  app.get('/v1/templates', async (request) => ({
    data: await templates.list(await actor(request), templateQuerySchema.parse(request.query)),
  }));
  app.post('/v1/templates', async (request, reply) => {
    const created = await templates.create(await actor(request), templateInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/templates/:id', async (request) =>
    templates.get(await actor(request), idParams.parse(request.params).id),
  );
  /** Cada gravação cria uma versão nova. */
  app.put('/v1/templates/:id', async (request) =>
    templates.update(await actor(request), idParams.parse(request.params).id, templateUpdateSchema.parse(request.body)),
  );
  app.delete('/v1/templates/:id', async (request, reply) => {
    await templates.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });
  app.get('/v1/templates/:id/versions', async (request) => ({
    data: await templates.versions(await actor(request), idParams.parse(request.params).id),
  }));
  app.post('/v1/templates/:id/test-sends', async (request, reply) => {
    const result = await transactional.sendTemplateTest(
      await actor(request),
      idParams.parse(request.params).id,
      templateTestSchema.parse(request.body),
    );
    return reply.status(202).send(result);
  });
  /** Prévia (template gravado ou conteúdo do editor): erros de Liquid/MJML vêm em `errors`. */
  app.post('/v1/template-previews', async (request) =>
    templates.preview(await actor(request), previewSchema.parse(request.body)),
  );

  app.get('/v1/transactional-notifications', async (request) => ({
    data: await transactional.list(await actor(request)),
  }));
  app.post('/v1/transactional-notifications', async (request, reply) => {
    const created = await transactional.create(await actor(request), notificationInputSchema.parse(request.body));
    return reply.status(201).send(created);
  });
  app.get('/v1/transactional-notifications/:id', async (request) =>
    transactional.get(await actor(request), idParams.parse(request.params).id),
  );
  app.patch('/v1/transactional-notifications/:id', async (request) =>
    transactional.update(
      await actor(request),
      idParams.parse(request.params).id,
      notificationUpdateSchema.parse(request.body),
    ),
  );
  app.delete('/v1/transactional-notifications/:id', async (request, reply) => {
    await transactional.remove(await actor(request), idParams.parse(request.params).id);
    return reply.status(204).send();
  });

  /** Envio transacional (seção 5.7). 202: a mensagem entrou na fila (ou já existia, com `duplicate`). */
  app.post('/v1/transactional/send', { bodyLimit: SEND_BODY_LIMIT }, async (request, reply) => {
    const result = await transactional.send(await actor(request), transactionalSendSchema.parse(request.body));
    return reply.status(result.duplicate ? 200 : 202).send(result);
  });

  app.get('/v1/messages', async (request) =>
    messages.list(await actor(request), messageQuerySchema.parse(request.query)),
  );
  app.get('/v1/messages/:id', async (request) => messages.get(await actor(request), idParams.parse(request.params).id));

  app.get('/v1/sending-health', async (request) => sendingHealth.overview(await actor(request)));
}
