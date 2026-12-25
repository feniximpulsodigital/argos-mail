/**
 * Catálogo das ferramentas de IA (seção 5.15). Leitura, escrita reversível (rascunhos e edições) e
 * ações sensíveis com `prepare_*` + confirmação. As descrições vêm em português e inglês, porque os
 * clientes MCP e os modelos podem estar em qualquer idioma. Tudo passa pelos mesmos services da API.
 */
import { problems } from '@argos/server-kit';
import { templateDocumentSchema } from '@argos/email';
import { z } from 'zod';
import { can, type Actor } from '../../access/permissions.ts';
import { graphSchema, triggerSchema } from '../../automations/graph.ts';
import { conditionSchema } from '../../segments/conditions.ts';
import { defineAction, defineTool, type SensitiveAction, type ToolContext, type ToolDefinition } from './registry.ts';

const uuid = z.uuid();
const limit = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);
const keyValues = z
  .array(z.object({ key: z.string().trim().min(1).max(64), value: z.string().max(2000) }).strict())
  .max(50);

function toRecord(items: readonly { key: string; value: string }[] | undefined): Record<string, string> | undefined {
  if (!items) return undefined;
  return Object.fromEntries(items.map((item) => [item.key, item.value]));
}

const SAO_PAULO = 'America/Sao_Paulo';
function brDateTime(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: SAO_PAULO, dateStyle: 'short', timeStyle: 'short' }).format(
    new Date(iso),
  );
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('pt-BR')} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------------------------
// Leitura

const readTools: ToolDefinition[] = [
  defineTool({
    name: 'workspace_summary',
    title: 'Resumo do workspace',
    description:
      'Resumo da conta: plano e uso, listas com quantidade de inscritos, campanhas recentes e saúde do envio. Use primeiro para se situar. — Account overview: plan usage, lists, recent campaigns and sending health. Call this first to get oriented.',
    input: z.object({}).strict(),
    permission: 'contacts.read',
    risk: 'read',
    run: async ({ actor, services }) => {
      const [usage, lists, broadcasts] = await Promise.all([
        services.usage.overview(),
        can(actor, 'lists.read') ? services.lists.list(actor) : Promise.resolve(null),
        can(actor, 'broadcasts.read') ? services.broadcasts.list(actor, { limit: 5 }) : Promise.resolve(null),
      ]);
      const health = can(actor, 'analytics.read') ? await services.sendingHealth.overview(actor) : null;
      return { usage, lists, recent_broadcasts: broadcasts, sending_health: health };
    },
  }),
  defineTool({
    name: 'search_contacts',
    title: 'Buscar contatos',
    description:
      'Busca contatos por email ou nome, opcionalmente dentro de uma lista. Paginado por cursor. — Search contacts by email or name, optionally within a list. Cursor-paginated.',
    input: z
      .object({
        query: z.string().trim().max(200).optional(),
        list_id: uuid.optional(),
        limit: limit(50, 20),
        cursor: uuid.optional(),
      })
      .strict(),
    permission: 'contacts.read',
    risk: 'read',
    run: ({ actor, services }, input) =>
      services.contacts.list(actor, {
        limit: input.limit,
        ...(input.query ? { q: input.query } : {}),
        ...(input.list_id ? { list_id: input.list_id } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      }),
  }),
  defineTool({
    name: 'get_contact',
    title: 'Ver contato',
    description:
      'Dados de um contato (por id ou email) e a linha do tempo recente: inscrições, emails, eventos. — A contact (by id or email) with its recent timeline.',
    input: z
      .object({ contact_id: uuid.optional(), email: z.email().optional() })
      .strict()
      .refine((value) => Boolean(value.contact_id ?? value.email), { error: 'Informe contact_id ou email.' }),
    permission: 'contacts.read',
    risk: 'read',
    run: async ({ actor, services }, input) => {
      let id = input.contact_id;
      if (!id && input.email) {
        const row = await services.contacts.findByEmail(workspace(actor), input.email);
        if (!row) throw problems.notFound('Contato não encontrado.');
        id = row.id;
      }
      if (!id) throw problems.unprocessable('Informe contact_id ou email.');
      const contact = await services.contacts.get(actor, id);
      const timeline = await services.contacts.timeline(actor, id, { limit: 20 });
      return { contact, timeline };
    },
  }),
  defineTool({
    name: 'list_lists',
    title: 'Listas',
    description: 'Listas de contatos com a quantidade de inscritos. — Contact lists with subscriber counts.',
    input: z.object({}).strict(),
    permission: 'lists.read',
    risk: 'read',
    run: ({ actor, services }) => services.lists.list(actor),
  }),
  defineTool({
    name: 'list_segments',
    title: 'Segmentos',
    description: 'Segmentos salvos com a contagem de membros. — Saved segments with member counts.',
    input: z.object({}).strict(),
    permission: 'contacts.read',
    risk: 'read',
    run: ({ actor, services }) => services.segments.list(actor),
  }),
  defineTool({
    name: 'count_segment',
    title: 'Contar segmento',
    description:
      'Conta quantos contatos atendem a uma árvore de condições (sem salvar) e mostra uma amostra. Use para testar um segmento antes de criá-lo. — Count contacts matching a condition tree (without saving), with a sample.',
    input: z.object({ definition: conditionSchema }).strict(),
    permission: 'contacts.read',
    risk: 'read',
    run: ({ actor, services }, input) => services.segments.preview(actor, input.definition),
  }),
  defineTool({
    name: 'list_templates',
    title: 'Templates',
    description:
      'Templates de email, filtráveis por categoria e nome. — Email templates, filterable by category and name.',
    input: z
      .object({
        category: z.enum(['marketing', 'transactional', 'system']).optional(),
        query: z.string().trim().max(120).optional(),
      })
      .strict(),
    permission: 'templates.read',
    risk: 'read',
    run: ({ actor, services }, input) =>
      services.templates.list(actor, {
        ...(input.category ? { category: input.category } : {}),
        ...(input.query ? { q: input.query } : {}),
      }),
  }),
  defineTool({
    name: 'get_template',
    title: 'Ver template',
    description:
      'Um template com o conteúdo atual (árvore de blocos ou MJML). — A template with its current content (block tree or MJML).',
    input: z.object({ template_id: uuid }).strict(),
    permission: 'templates.read',
    risk: 'read',
    run: ({ actor, services }, input) => services.templates.get(actor, input.template_id),
  }),
  defineTool({
    name: 'preview_template',
    title: 'Prévia do template',
    description:
      'Renderiza um template com dados de teste e devolve assunto, HTML e texto. — Render a template with test data; returns subject, HTML and text.',
    input: z.object({ template_id: uuid, variables: keyValues.optional() }).strict(),
    permission: 'templates.read',
    risk: 'read',
    run: ({ actor, services }, input) => {
      const variables = toRecord(input.variables);
      return services.templates.preview(actor, {
        template_id: input.template_id,
        ...(variables ? { variables } : {}),
      });
    },
  }),
  defineTool({
    name: 'list_senders',
    title: 'Remetentes',
    description:
      'Remetentes configurados (necessários para criar campanhas). — Configured senders (needed to create campaigns).',
    input: z.object({}).strict(),
    permission: 'settings.read',
    risk: 'read',
    run: ({ actor, services }) => services.senders.list(actor),
  }),
  defineTool({
    name: 'list_broadcasts',
    title: 'Campanhas',
    description: 'Campanhas, filtráveis por situação. — Campaigns, filterable by status.',
    input: z
      .object({
        status: z.enum(['draft', 'scheduled', 'sending', 'paused', 'completed', 'canceled', 'failed']).optional(),
        limit: limit(50, 20),
      })
      .strict(),
    permission: 'broadcasts.read',
    risk: 'read',
    run: ({ actor, services }, input) =>
      services.broadcasts.list(actor, { limit: input.limit, ...(input.status ? { status: input.status } : {}) }),
  }),
  defineTool({
    name: 'get_broadcast_report',
    title: 'Relatório da campanha',
    description:
      'Resultados de uma campanha: funil (enviados, entregues, aberturas, cliques, descadastros), variações e links. — Campaign results: funnel, variants and links.',
    input: z.object({ broadcast_id: uuid }).strict(),
    permission: 'broadcasts.read',
    risk: 'read',
    run: async ({ actor, services }, input) => ({
      broadcast: await services.broadcasts.get(actor, input.broadcast_id),
      report: await services.broadcasts.report(actor, input.broadcast_id),
    }),
  }),
  defineTool({
    name: 'list_automations',
    title: 'Automações',
    description: 'Automações com situação e gatilho. — Automations with status and trigger.',
    input: z.object({}).strict(),
    permission: 'automations.read',
    risk: 'read',
    run: ({ actor, services }) => services.automations.list(actor),
  }),
  defineTool({
    name: 'get_automation_stats',
    title: 'Estatísticas da automação',
    description:
      'Uma automação com o fluxo e as estatísticas por passo (visitas, concluídos, pulados, erros, ramos). — An automation with per-step statistics.',
    input: z.object({ automation_id: uuid }).strict(),
    permission: 'automations.read',
    risk: 'read',
    run: async ({ actor, services }, input) => ({
      automation: await services.automations.get(actor, input.automation_id),
      stats: await services.automations.stats(actor, input.automation_id),
    }),
  }),
  defineTool({
    name: 'deliverability_report',
    title: 'Diagnóstico de entregabilidade',
    description:
      'Saúde do envio nos últimos 30 dias: taxas de bounce e reclamação, domínios e verificação de DNS. — Sending health for the last 30 days: bounce/complaint rates, domains and DNS verification.',
    input: z.object({}).strict(),
    permission: 'analytics.read',
    risk: 'read',
    run: async ({ actor, services }) => ({
      health: await services.sendingHealth.overview(actor),
      domains: can(actor, 'settings.read') ? await services.domains.list(actor) : null,
    }),
  }),
];

// ---------------------------------------------------------------------------------------------
// Escrita reversível: rascunhos e edições

const contactFields = {
  first_name: z.string().trim().max(120).optional(),
  last_name: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(40).optional(),
  custom_fields: keyValues.optional(),
};

const writeTools: ToolDefinition[] = [
  defineTool({
    name: 'create_contact',
    title: 'Criar contato',
    description:
      'Cria um contato. Campos personalizados vão em custom_fields (chave/valor). — Create a contact; custom fields go in custom_fields (key/value).',
    input: z.object({ email: z.email(), ...contactFields }).strict(),
    permission: 'contacts.write',
    risk: 'write',
    run: ({ actor, services }, input) => {
      const custom = toRecord(input.custom_fields);
      return services.contacts.create(actor, {
        email: input.email,
        ...(input.first_name !== undefined ? { first_name: input.first_name } : {}),
        ...(input.last_name !== undefined ? { last_name: input.last_name } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(custom ? { custom } : {}),
      });
    },
  }),
  defineTool({
    name: 'update_contact',
    title: 'Editar contato',
    description: 'Atualiza nome, telefone ou campos personalizados de um contato. — Update a contact.',
    input: z.object({ contact_id: uuid, ...contactFields }).strict(),
    permission: 'contacts.write',
    risk: 'write',
    idempotent: true,
    run: ({ actor, services }, input) => {
      const custom = toRecord(input.custom_fields);
      return services.contacts.update(actor, input.contact_id, {
        ...(input.first_name !== undefined ? { first_name: input.first_name } : {}),
        ...(input.last_name !== undefined ? { last_name: input.last_name } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(custom ? { custom } : {}),
      });
    },
  }),
  defineTool({
    name: 'subscribe_contact',
    title: 'Inscrever em lista',
    description:
      'Inscreve um contato numa lista. Nunca reinscreve quem se descadastrou; lista com confirmação dupla manda o email de confirmação. — Subscribe a contact to a list; never resubscribes unsubscribed contacts.',
    input: z.object({ list_id: uuid, contact_id: uuid }).strict(),
    permission: 'lists.write',
    risk: 'write',
    idempotent: true,
    run: ({ actor, services }, input) =>
      services.lists.subscribe(actor, input.list_id, { contact_id: input.contact_id, resubscribe: false }),
  }),
  defineTool({
    name: 'create_segment',
    title: 'Criar segmento',
    description:
      'Salva um segmento a partir de uma árvore de condições (teste antes com count_segment). — Save a segment from a condition tree (test it first with count_segment).',
    input: z
      .object({
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(500).optional(),
        definition: conditionSchema,
      })
      .strict(),
    permission: 'contacts.write',
    risk: 'write',
    run: ({ actor, services }, input) =>
      services.segments.create(actor, {
        name: input.name,
        definition: input.definition,
        ...(input.description ? { description: input.description } : {}),
      }),
  }),
  defineTool({
    name: 'create_template_draft',
    title: 'Criar template',
    description:
      'Cria um template a partir da árvore de blocos do editor (heading, text, button, image, divider, spacer, html, footer, columns). Marketing precisa de um bloco footer com {{ unsubscribe_url }}. Ele abre no editor para ajuste. — Create a template from the editor block tree; marketing templates need a footer block with {{ unsubscribe_url }}.',
    input: z
      .object({
        name: z.string().trim().min(1).max(120),
        category: z.enum(['marketing', 'transactional']),
        subject: z.string().trim().min(1).max(300),
        preheader: z.string().max(300).optional(),
        document: templateDocumentSchema,
      })
      .strict(),
    permission: 'templates.write',
    risk: 'write',
    run: ({ actor, services }, input) =>
      services.templates.create(actor, {
        name: input.name,
        category: input.category,
        subject: input.subject,
        preheader: input.preheader ?? '',
        editor: 'blocks',
        document: input.document,
      }),
  }),
  defineTool({
    name: 'update_template',
    title: 'Editar template',
    description:
      'Grava uma nova versão de um template de blocos (assunto, pré-cabeçalho e/ou documento). — Save a new version of a block template.',
    input: z
      .object({
        template_id: uuid,
        name: z.string().trim().min(1).max(120).optional(),
        subject: z.string().trim().min(1).max(300),
        preheader: z.string().max(300).optional(),
        document: templateDocumentSchema,
      })
      .strict(),
    permission: 'templates.write',
    risk: 'write',
    run: ({ actor, services }, input) =>
      services.templates.update(actor, input.template_id, {
        ...(input.name ? { name: input.name } : {}),
        subject: input.subject,
        preheader: input.preheader ?? '',
        editor: 'blocks',
        document: input.document,
      }),
  }),
  defineTool({
    name: 'create_broadcast_draft',
    title: 'Criar rascunho de campanha',
    description:
      'Cria uma campanha em rascunho (listas, segmento opcional, remetente e template). Enviar ou agendar é outra etapa, com confirmação. — Create a draft campaign; sending is a separate, confirmed step.',
    input: z
      .object({
        name: z.string().trim().min(1).max(200),
        list_ids: z.array(uuid).min(1).max(20),
        segment_id: uuid.optional(),
        sender_id: uuid,
        template_id: uuid,
        subject: z.string().trim().min(1).max(300).optional(),
      })
      .strict(),
    permission: 'broadcasts.write',
    risk: 'write',
    run: ({ actor, services }, input) =>
      services.broadcasts.create(actor, {
        name: input.name,
        list_ids: input.list_ids,
        segment_id: input.segment_id ?? null,
        sender_id: input.sender_id,
        variants: [{ template_id: input.template_id, subject: input.subject ?? null }],
      }),
  }),
  defineTool({
    name: 'create_automation_draft',
    title: 'Criar rascunho de automação',
    description:
      'Cria uma automação pausada (gatilho + fluxo de passos: wait, send_email, condition, filter, list_add, list_remove, ab_split, webhook, list_status, exit). Ativar é outra etapa, com confirmação. — Create a paused automation draft; activation is a separate, confirmed step.',
    input: z
      .object({
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(500).optional(),
        trigger: triggerSchema,
        entry_mode: z.enum(['once', 'every']).default('once'),
        graph: graphSchema,
      })
      .strict(),
    permission: 'automations.write',
    risk: 'write',
    run: ({ actor, services }, input) =>
      services.automations.create(actor, {
        name: input.name,
        trigger: input.trigger,
        entry_mode: input.entry_mode,
        graph: input.graph,
        ...(input.description ? { description: input.description } : {}),
      }),
  }),
];

// ---------------------------------------------------------------------------------------------
// Ações sensíveis (prepare_* + confirmação)

export const sensitiveActions: SensitiveAction[] = [
  defineAction({
    action: 'send_broadcast',
    title: 'Enviar ou agendar campanha',
    description:
      'Prepara o envio (agora ou agendado) de uma campanha em rascunho; devolve o resumo para confirmação. — Prepare sending or scheduling a draft campaign; returns a summary to confirm.',
    input: z.object({ broadcast_id: uuid, scheduled_at: z.iso.datetime({ offset: true }).optional() }).strict(),
    permission: 'broadcasts.write',
    prepare: async ({ actor, services }, input) => {
      const broadcast = await services.broadcasts.get(actor, input.broadcast_id);
      if (!['draft', 'paused', 'failed', 'scheduled'].includes(broadcast.status)) {
        throw problems.conflict(`A campanha está "${broadcast.status}" e não pode ser enviada.`);
      }
      const { recipients } = await services.broadcasts.estimate(actor, {
        list_ids: broadcast.list_ids,
        segment_id: broadcast.segment_id,
      });
      const lists = can(actor, 'lists.read') ? await services.lists.list(actor) : [];
      const names = broadcast.list_ids.map((id) => lists.find((list) => list.id === id)?.name ?? id);
      const when = input.scheduled_at ? `em ${brDateTime(input.scheduled_at)} (horário de Brasília)` : 'agora';
      const segment = broadcast.segment_id ? ', filtrada por segmento' : '';
      return {
        summary: `Vai enviar a campanha "${broadcast.name}" para ${plural(recipients, 'contato', 'contatos')} da(s) lista(s) ${names.join(', ')}${segment}, ${when}.`,
        details: { recipients, lists: names, scheduled_at: input.scheduled_at ?? null },
      };
    },
    execute: ({ actor, services }, input) =>
      services.broadcasts.changeState(
        actor,
        input.broadcast_id,
        input.scheduled_at ? { status: 'scheduled', scheduled_at: input.scheduled_at } : { status: 'sending' },
      ),
  }),
  defineAction({
    action: 'send_transactional',
    title: 'Enviar email transacional',
    description:
      'Prepara o envio de uma notificação transacional configurada para um destinatário. — Prepare sending a configured transactional notification to one recipient.',
    input: z
      .object({
        notification: z.string().trim().min(1).max(100),
        email: z.email(),
        first_name: z.string().trim().max(120).optional(),
        data: keyValues.optional(),
      })
      .strict(),
    permission: 'transactional.write',
    prepare: async ({ actor, services }, input) => {
      const notifications = await services.transactional.list(actor);
      const notification = notifications.find((item) => item.key === input.notification);
      if (!notification) throw problems.unprocessable(`Notificação "${input.notification}" não encontrada.`);
      return {
        summary: `Vai enviar a notificação "${notification.name}" para ${input.email}.`,
        details: { notification: notification.key, email: input.email },
      };
    },
    execute: ({ actor, services }, input) =>
      services.transactional.send(actor, {
        notification: input.notification,
        contact: { email: input.email, ...(input.first_name ? { first_name: input.first_name } : {}) },
        data: toRecord(input.data) ?? {},
        cc: [],
        bcc: [],
        attachments: [],
        metadata: { source: 'ai' },
        tracking: {},
      }),
  }),
  defineAction({
    action: 'activate_automation',
    title: 'Ativar automação',
    description:
      'Prepara a ativação de uma automação (ela passa a inscrever contatos e enviar emails). — Prepare activating an automation.',
    input: z.object({ automation_id: uuid }).strict(),
    permission: 'automations.write',
    prepare: async ({ actor, services }, input) => {
      const automation = await services.automations.get(actor, input.automation_id);
      if (automation.status === 'active') throw problems.conflict('A automação já está ativa.');
      const steps = automation.graph.nodes.length;
      return {
        summary: `Vai ativar a automação "${automation.name}" (gatilho: ${automation.trigger.kind}, ${plural(steps, 'passo', 'passos')}). A partir daí ela inscreve contatos e envia emails sozinha.`,
        details: { trigger: automation.trigger.kind, steps },
      };
    },
    execute: ({ actor, services }, input) =>
      services.automations.changeState(actor, input.automation_id, { status: 'active' }),
  }),
  defineAction({
    action: 'delete_contact',
    title: 'Excluir contato',
    description:
      'Prepara a exclusão definitiva de um contato e do histórico dele (LGPD). — Prepare permanently deleting a contact and its history.',
    input: z.object({ contact_id: uuid }).strict(),
    permission: 'contacts.write',
    prepare: async ({ actor, services }, input) => {
      const contact = await services.contacts.get(actor, input.contact_id);
      return {
        summary: `Vai excluir definitivamente o contato ${contact.email}, com inscrições e histórico. Não dá para desfazer.`,
        details: { email: contact.email },
      };
    },
    execute: async ({ actor, services }, input) => {
      await services.contacts.remove(actor, input.contact_id);
      return { deleted: true };
    },
  }),
  defineAction({
    action: 'import_contacts',
    title: 'Importar contatos em massa',
    description:
      'Prepara a criação ou atualização de até 1000 contatos de uma vez. — Prepare creating or updating up to 1000 contacts at once.',
    input: z
      .object({
        contacts: z
          .array(
            z
              .object({
                email: z.email(),
                first_name: z.string().trim().max(120).optional(),
                last_name: z.string().trim().max(120).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(1000),
        update_existing: z.boolean().default(true),
      })
      .strict(),
    permission: 'contacts.write',
    prepare: (_ctx, input) =>
      Promise.resolve({
        summary: `Vai criar ou ${input.update_existing ? 'atualizar' : 'ignorar os já existentes de'} ${plural(input.contacts.length, 'contato', 'contatos')}.`,
        details: { count: input.contacts.length, sample: input.contacts.slice(0, 5).map((item) => item.email) },
      }),
    execute: ({ actor, services }, input) =>
      services.contacts.upsertBatch(actor, { contacts: input.contacts, update_existing: input.update_existing }),
  }),
];

export const sensitiveActionMap: ReadonlyMap<string, SensitiveAction> = new Map(
  sensitiveActions.map((action) => [action.action, action]),
);

function prepareTool(action: SensitiveAction): ToolDefinition {
  return {
    name: `prepare_${action.action}`,
    title: `Preparar: ${action.title.toLowerCase()}`,
    description: `${action.description} Nada acontece até a confirmação. — Nothing happens until it is confirmed.`,
    input: action.input,
    permission: action.permission,
    risk: 'sensitive',
    run: async (ctx: ToolContext, input: unknown) => {
      const data = input as Record<string, unknown>;
      const prepared = await action.prepare(ctx, data);
      const confirmation = await ctx.services.ai.confirmations.create(ctx, action, data, prepared);
      if (ctx.channel === 'assistant') {
        // O modelo nunca recebe o token: a pessoa confirma no cartão do console.
        return {
          status: 'awaiting_human_confirmation',
          confirmation_id: confirmation.id,
          summary: confirmation.summary,
          details: confirmation.details,
          expires_at: confirmation.expires_at,
          note: 'Um cartão com o botão Confirmar foi mostrado ao usuário. Não repita a ação; aguarde a decisão dele.',
        };
      }
      return {
        status: 'awaiting_confirmation',
        action: confirmation.action,
        summary: confirmation.summary,
        details: confirmation.details,
        confirmation_token: confirmation.confirmation_token,
        expires_at: confirmation.expires_at,
        note: 'Mostre o resumo ao usuário e só chame confirm_action com este token se ele concordar explicitamente.',
      };
    },
  };
}

/** Só no MCP: no assistente, quem confirma é a pessoa, pelo botão. */
export const confirmTool: ToolDefinition = defineTool({
  name: 'confirm_action',
  title: 'Confirmar ação preparada',
  description:
    'Executa uma ação preparada por uma ferramenta prepare_*, com o token de uso único devolvido por ela. Só chame depois que o usuário concordar com o resumo. — Execute an action prepared by a prepare_* tool with its single-use token; only after the user explicitly agrees.',
  input: z
    .object({
      action: z.string().trim().min(1).max(60),
      confirmation_token: z.string().trim().min(10).max(200),
    })
    .strict(),
  // A permissão da ação é conferida na execução.
  permission: null,
  risk: 'sensitive',
  run: (ctx, input) =>
    ctx.services.ai.confirmations.confirm(ctx, sensitiveActionMap, input.confirmation_token, input.action),
});

/** Ferramentas por canal, em ordem estável (o cache de prompt depende disso). */
export function toolsFor(channel: 'mcp' | 'assistant'): ToolDefinition[] {
  const tools = [...readTools, ...writeTools, ...sensitiveActions.map(prepareTool)];
  return channel === 'mcp' ? [...tools, confirmTool] : tools;
}

function workspace(actor: Actor): string {
  if (!actor.workspaceId) throw problems.unprocessable('Workspace não informado.');
  return actor.workspaceId;
}
