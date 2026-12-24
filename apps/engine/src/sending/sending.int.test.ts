import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startEngineHarness, TENANT_ID, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';

let h: EngineHarness;
let owner: ConsoleClient;

const DOMAIN = 'loja-exemplo.com.br';

const blocksTemplate = (subject: string, text: string) => ({
  name: `Template ${subject}`,
  category: 'transactional',
  subject,
  preheader: 'Resumo do pedido',
  editor: 'blocks',
  document: {
    version: 1,
    settings: {},
    blocks: [
      { type: 'heading', id: 'h1', text: 'Olá, {{ contact.first_name }}!' },
      { type: 'text', id: 't1', html: `<p>${text}</p>` },
      { type: 'button', id: 'b1', text: 'Ver pedido', url: 'https://loja-exemplo.com.br/pedidos/{{ data.pedido }}' },
    ],
  },
});

function json<T>(response: LightMyRequestResponse, status: number): Promise<T> {
  if (response.statusCode !== status) {
    return Promise.reject(
      new Error(`esperado ${String(status)}, veio ${String(response.statusCode)}: ${response.body}`),
    );
  }
  return Promise.resolve(response.json<T>());
}

let senderId = '';
let templateId = '';

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
  h.resolver.ns.set(DOMAIN, ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com']);
  h.resolver.mx.set(DOMAIN, [{ exchange: 'mx.zoho.com', priority: 10 }]);
  h.resolver.txt.set(DOMAIN, [['v=spf1 include:zoho.com ~all']]);
}, 120_000);

afterAll(async () => {
  await h.close();
});

describe('domínio de envio em 3 passos', () => {
  it('recusa email gratuito e domínio de outro cliente', async () => {
    const free = await owner.request({ method: 'POST', url: '/v1/sending-domains', payload: { domain: 'gmail.com' } });
    expect(free.statusCode).toBe(422);
    expect(free.json<{ detail: string }>().detail).toContain('email gratuito');

    h.registry.taken.add('de-outro.com.br');
    const taken = await owner.request({
      method: 'POST',
      url: '/v1/sending-domains',
      payload: { domain: 'de-outro.com.br' },
    });
    expect(taken.statusCode).toBe(409);
  });

  it('cria a identidade, lê o DNS atual, mostra os registros e verifica avisando por email', async () => {
    h.registry.pending.add(DOMAIN);
    const domain = await json<{
      id: string;
      status: string;
      records: { purpose: string; type: string; name: string }[];
      dns: { provider: string; mx: string[]; spf: string; dmarc: string | null };
    }>(
      await owner.request({ method: 'POST', url: '/v1/sending-domains', payload: { domain: 'Loja-Exemplo.com.br' } }),
      201,
    );
    expect(domain.status).toBe('pending');
    expect(domain.dns).toMatchObject({
      provider: 'Cloudflare',
      mx: ['mx.zoho.com'],
      spf: 'v=spf1 include:zoho.com ~all',
      dmarc: null,
    });
    expect(domain.records.map((r) => r.purpose)).toEqual([
      'dkim',
      'dkim',
      'dkim',
      'mail_from_mx',
      'mail_from_spf',
      'dmarc',
    ]);
    expect(domain.records[3]).toMatchObject({ type: 'MX', name: `envio.${DOMAIN}` });

    // Plano com 1 domínio: o segundo é recusado.
    const second = await owner.request({
      method: 'POST',
      url: '/v1/sending-domains',
      payload: { domain: 'outra-loja.com.br' },
    });
    expect(second.statusCode).toBe(422);
    expect(second.json()).toMatchObject({ resource: 'sending_domains' });

    // Antes da verificação, nada de remetente.
    const early = await owner.request({
      method: 'POST',
      url: '/v1/senders',
      payload: { email: `contato@${DOMAIN}`, name: 'Loja Exemplo' },
    });
    expect(early.statusCode).toBe(422);
    expect(early.json<{ detail: string }>().detail).toContain('ainda não foi verificado');

    // O DMARC que já existe é mantido (nunca sugerimos um segundo).
    h.resolver.txt.set(`_dmarc.${DOMAIN}`, [['v=DMARC1; p=quarantine']]);
    const stillPending = await h.services.domains.checkPending();
    expect(stillPending).toEqual({ checked: 1, verified: 0 });
    h.registry.pending.delete(DOMAIN);
    const before = h.mailer.sent.length;
    expect(await h.services.domains.checkPending()).toEqual({ checked: 1, verified: 1 });
    const notice = h.mailer.sent.slice(before);
    expect(notice).toEqual([expect.objectContaining({ to: 'dono@cliente.test' })]);
    expect(notice[0]?.subject).toContain(DOMAIN);

    const verified = await json<{ status: string; records: { purpose: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/sending-domains/${domain.id}` }),
      200,
    );
    expect(verified.status).toBe('verified');
    expect(verified.records.map((r) => r.purpose)).not.toContain('dmarc');

    // "Enviar para meu técnico".
    const sent = await owner.request({
      method: 'POST',
      url: `/v1/sending-domains/${domain.id}/dns-instructions`,
      payload: { email: 'tecnico@agencia.test' },
    });
    expect(sent.statusCode).toBe(202);
    expect(h.mailer.sent.at(-1)).toMatchObject({ to: 'tecnico@agencia.test' });
    expect(h.mailer.sent.at(-1)?.text).toContain(`envio.${DOMAIN}`);
  });

  it('remetente só em domínio verificado da conta', async () => {
    const foreign = await owner.request({
      method: 'POST',
      url: '/v1/senders',
      payload: { email: 'contato@nao-cadastrado.com.br', name: 'X' },
    });
    expect(foreign.statusCode).toBe(422);
    const sender = await json<{ id: string; is_default: boolean; reply_to: string | null }>(
      await owner.request({
        method: 'POST',
        url: '/v1/senders',
        payload: { email: `Contato@${DOMAIN}`, name: 'Loja Exemplo', reply_to: 'atendimento@loja-exemplo.com.br' },
      }),
      201,
    );
    expect(sender.is_default).toBe(true);
    senderId = sender.id;
  });
});

describe('templates', () => {
  it('Liquid com erro não grava, e a prévia mostra o erro com a parte', async () => {
    const broken = await owner.request({
      method: 'POST',
      url: '/v1/templates',
      payload: blocksTemplate('Pedido {{ data.pedido | filtro_que_nao_existe }}', 'x'),
    });
    expect(broken.statusCode).toBe(422);
    expect(broken.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe('subject');

    const preview = await json<{ ok: boolean; errors: { part: string; message: string }[] }>(
      await owner.request({
        method: 'POST',
        url: '/v1/template-previews',
        payload: { content: { ...blocksTemplate('Oi', '{% if %}'), name: undefined, category: undefined } },
      }),
      200,
    );
    expect(preview.ok).toBe(false);
    expect(preview.errors[0]?.part).toBe('mjml');
  });

  it('grava versões, renderiza a prévia com variáveis escapadas', async () => {
    const created = await json<{ id: string; current_version: number }>(
      await owner.request({
        method: 'POST',
        url: '/v1/templates',
        payload: blocksTemplate('Pedido {{ data.pedido }} confirmado', 'Seu pedido {{ data.pedido }} foi confirmado.'),
      }),
      201,
    );
    templateId = created.id;
    expect(created.current_version).toBe(1);
    const updated = await json<{ current_version: number }>(
      await owner.request({
        method: 'PUT',
        url: `/v1/templates/${templateId}`,
        payload: blocksTemplate('Pedido {{ data.pedido }} confirmado!', 'Seu pedido {{ data.pedido }} foi confirmado.'),
      }),
      200,
    );
    expect(updated.current_version).toBe(2);
    const versions = await json<{ data: { version: number }[] }>(
      await owner.request({ method: 'GET', url: `/v1/templates/${templateId}/versions` }),
      200,
    );
    expect(versions.data.map((v) => v.version)).toEqual([2, 1]);

    const preview = await json<{ ok: boolean; subject: string; html: string; text: string }>(
      await owner.request({
        method: 'POST',
        url: '/v1/template-previews',
        payload: { template_id: templateId, variables: { data: { pedido: '<b>42</b>' } } },
      }),
      200,
    );
    expect(preview.ok).toBe(true);
    expect(preview.subject).toBe('Pedido <b>42</b> confirmado!');
    expect(preview.html).toContain('&lt;b&gt;42&lt;/b&gt;');
    expect(preview.html).not.toContain('<b>42</b>');
    expect(preview.text).toContain('Olá, Maria!');
  });
});

describe('envio transacional', () => {
  let apiKey = '';

  beforeAll(async () => {
    await json(
      await owner.request({
        method: 'POST',
        url: '/v1/transactional-notifications',
        payload: { key: 'pedido-confirmado', name: 'Pedido confirmado', template_id: templateId, sender_id: senderId },
      }),
      201,
    );
    apiKey = (
      await json<{ secret: string }>(
        await owner.request({
          method: 'POST',
          url: '/v1/api-keys',
          payload: { name: 'loja', permissions: ['transactional.write'] },
        }),
        201,
      )
    ).secret;
  });

  const send = (payload: Record<string, unknown>, key = apiKey) =>
    h.withKey(key, { method: 'POST', url: '/v1/transactional/send', payload });

  it('envia com o remetente verificado, cria o contato, anexo inline, cc/bcc e rastreamento', async () => {
    const before = h.adapter.sent.length;
    const qr = Buffer.from('png-de-teste').toString('base64');
    const response = await send({
      notification: 'pedido-confirmado',
      contact: { email: 'Cliente@Exemplo.test', first_name: 'Ana' },
      data: { pedido: '1001' },
      cc: ['financeiro@exemplo.test'],
      bcc: ['auditoria@exemplo.test'],
      attachments: [
        { filename: 'qr.png', content_type: 'image/png', content: qr, content_id: 'qr-pedido' },
        { filename: 'nota.pdf', content_type: 'application/pdf', content: qr },
      ],
      metadata: { origem: 'loja' },
    });
    const message = await json<{ id: string; status: string; to: string; contact_id: string }>(response, 202);
    expect(message.status).toBe('sent');
    expect(message.to).toBe('cliente@exemplo.test');

    const sent = h.adapter.sent.slice(before);
    expect(sent).toHaveLength(1);
    const email = sent[0]?.email;
    expect(email?.from).toEqual({ email: `contato@${DOMAIN}`, name: 'Loja Exemplo' });
    expect(email?.replyTo).toEqual([{ email: 'atendimento@loja-exemplo.com.br' }]);
    expect(email?.cc).toEqual([{ email: 'financeiro@exemplo.test' }]);
    expect(email?.bcc).toEqual([{ email: 'auditoria@exemplo.test' }]);
    expect(email?.subject).toBe('Pedido 1001 confirmado!');
    expect(email?.attachments?.map((a) => [a.filename, a.disposition, a.contentId])).toEqual([
      ['qr.png', 'inline', 'qr-pedido'],
      ['nota.pdf', 'attachment', undefined],
    ]);
    expect(sent[0]?.context).toEqual({ tenantId: TENANT_ID, stream: 'transactional' });
    expect(email?.tags).toMatchObject({ message_id: message.id });

    // Link rastreado e pixel: clique redireciona para o link original e registra o evento.
    const html = email?.html ?? '';
    expect(html).not.toContain('https://loja-exemplo.com.br/pedidos/1001');
    const click = /https:\/\/cliente\.argos\.test(\/t\/c\/[^"]+)/.exec(html)?.[1] ?? '';
    const pixel = /https:\/\/cliente\.argos\.test(\/t\/o\/[^"]+)/.exec(html)?.[1] ?? '';
    const redirect = await h.publicApp.inject({ method: 'GET', url: click });
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers.location).toBe('https://loja-exemplo.com.br/pedidos/1001');
    const gif = await h.publicApp.inject({ method: 'GET', url: pixel });
    expect(gif.headers['content-type']).toBe('image/gif');
    const forged = await h.publicApp.inject({ method: 'GET', url: `${click.slice(0, -3)}xyz` });
    expect(forged.statusCode).toBe(404);

    const detail = await json<{ events: { kind: string }[]; opened_at: string; clicked_at: string }>(
      await owner.request({ method: 'GET', url: `/v1/messages/${message.id}` }),
      200,
    );
    expect(detail.events.map((e) => e.kind)).toEqual(['sent', 'click', 'open']);
    expect(detail.opened_at).not.toBeNull();

    // Anexos não ficam guardados depois do envio.
    const stored = await h.pool.query('SELECT attachments_enc FROM message_payloads WHERE message_id = $1', [
      message.id,
    ]);
    expect(stored.rows[0]).toEqual({ attachments_enc: null });
    const contact = await h.pool.query('SELECT first_name FROM contacts WHERE id = $1', [message.contact_id]);
    expect(contact.rows[0]).toEqual({ first_name: 'Ana' });
  });

  it('duas chamadas simultâneas com o mesmo external_id: um envio, o mesmo id', async () => {
    const before = h.adapter.sent.length;
    const payload = {
      notification: 'pedido-confirmado',
      contact: { email: 'simultaneo@exemplo.test' },
      data: { pedido: '2002' },
      external_id: 'pedido-2002',
    };
    const [a, b] = await Promise.all([send(payload), send(payload)]);
    const ids = [a, b].map((r) => r.json<{ id: string }>().id);
    expect(ids[0]).toBe(ids[1]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    const again = await send(payload);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ id: string; duplicate: boolean }>()).toMatchObject({ id: ids[0], duplicate: true });
    expect(h.adapter.sent.length - before).toBe(1);
  });

  it('recusa "De" de domínio que deixou de ser verificado', async () => {
    h.registry.pending.add(DOMAIN);
    const [row] = (await h.pool.query('SELECT id FROM sending_domains')).rows as { id: string }[];
    await h.pool.query("UPDATE sending_domains SET status = 'pending' WHERE id = $1", [row?.id]);
    const before = h.adapter.sent.length;
    const refused = await send({ notification: 'pedido-confirmado', contact: { email: 'x@exemplo.test' }, data: {} });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ detail: string }>().detail).toContain('ainda não foi verificado');
    expect(h.adapter.sent.length).toBe(before);
    h.registry.pending.delete(DOMAIN);
    await h.services.domains.check(row?.id ?? '');
  });

  it('chave sem transactional.write recebe 403; notificação desconhecida 404', async () => {
    const reader = (
      await json<{ secret: string }>(
        await owner.request({
          method: 'POST',
          url: '/v1/api-keys',
          payload: { name: 'leitura', permissions: ['transactional.read'] },
        }),
        201,
      )
    ).secret;
    const denied = await send({ notification: 'pedido-confirmado', contact: { email: 'x@exemplo.test' } }, reader);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ required_permission: 'transactional.write' });
    const missing = await send({ notification: 'nao-existe', contact: { email: 'x@exemplo.test' } });
    expect(missing.statusCode).toBe(404);
  });
});

describe('eventos do SES pelo SNS', () => {
  const sns = (body: unknown) =>
    h.publicApp.inject({
      method: 'POST',
      url: '/webhooks/ses-events',
      headers: { 'content-type': 'text/plain; charset=UTF-8' },
      payload: JSON.stringify(body),
    });

  it('confirma a assinatura do tópico pela SubscribeURL', async () => {
    const url = 'https://sns.sa-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=tok';
    const response = await sns(
      h.snsSign({
        Type: 'SubscriptionConfirmation',
        MessageId: 'sub-1',
        Message: 'You have chosen to subscribe',
        Timestamp: '2026-12-20T12:00:00.000Z',
        SubscribeURL: url,
        Token: 'tok',
      }),
    );
    expect(response.json()).toMatchObject({ outcome: 'confirmed' });
    expect(h.snsFetched).toEqual([url]);
  });

  it('recusa assinatura inválida e tópico de outro cliente', async () => {
    const message = h.snsSign({
      Type: 'Notification',
      MessageId: 'n-forjada',
      Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'memory-1' } }),
      Timestamp: '2026-12-20T12:00:00.000Z',
    });
    const tampered = await sns({
      ...message,
      Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'memory-1' } }),
    });
    expect(tampered.statusCode).toBe(403);
    const otherTopic = await sns(
      h.snsSign({
        Type: 'Notification',
        MessageId: 'n-outro',
        TopicArn: 'arn:aws:sns:sa-east-1:123456789012:argos-outro',
        Message: '{}',
        Timestamp: '2026-12-20T12:00:00.000Z',
      }),
    );
    expect(otherTopic.statusCode).toBe(403);
  });

  it('entrega, depois hard bounce suprime o contato; o próximo envio não sai', async () => {
    const message = await json<{ id: string }>(
      await h.withKey(
        (
          await json<{ secret: string }>(
            await owner.request({
              method: 'POST',
              url: '/v1/api-keys',
              payload: { name: 'b', permissions: ['transactional.write'] },
            }),
            201,
          )
        ).secret,
        {
          method: 'POST',
          url: '/v1/transactional/send',
          payload: { notification: 'pedido-confirmado', contact: { email: 'inexistente@exemplo.test' }, data: {} },
        },
      ),
      202,
    );
    const provider = (await h.pool.query('SELECT provider_message_id FROM messages WHERE id = $1', [message.id]))
      .rows[0] as {
      provider_message_id: string;
    };
    const event = (eventType: string, extra: Record<string, unknown>) =>
      JSON.stringify({ eventType, mail: { messageId: provider.provider_message_id }, ...extra });

    const delivered = await sns(
      h.snsSign({
        Type: 'Notification',
        MessageId: 'n-1',
        Message: event('Delivery', { delivery: {} }),
        Timestamp: '2026-12-20T12:00:00.000Z',
      }),
    );
    expect(delivered.json()).toMatchObject({ outcome: 'processed' });
    const bounce = h.snsSign({
      Type: 'Notification',
      MessageId: 'n-2',
      Message: event('Bounce', {
        bounce: {
          bounceType: 'Permanent',
          bounceSubType: 'General',
          bouncedRecipients: [
            { emailAddress: 'inexistente@exemplo.test', diagnosticCode: 'smtp; 550 5.1.1 user unknown' },
          ],
        },
      }),
      Timestamp: '2026-12-20T12:00:01.000Z',
    });
    expect((await sns(bounce)).json()).toMatchObject({ outcome: 'processed' });
    // O SNS entrega pelo menos uma vez: a repetição é ignorada.
    expect((await sns(bounce)).json()).toMatchObject({ outcome: 'duplicate' });

    const detail = await json<{ status: string; events: { kind: string }[] }>(
      await owner.request({ method: 'GET', url: `/v1/messages/${message.id}` }),
      200,
    );
    expect(detail.status).toBe('bounced');
    expect(detail.events.map((e) => e.kind)).toEqual(['sent', 'delivered', 'bounce']);

    const before = h.adapter.sent.length;
    const next = await owner.request({
      method: 'POST',
      url: '/v1/transactional/send',
      payload: { notification: 'pedido-confirmado', contact: { email: 'inexistente@exemplo.test' }, data: {} },
    });
    expect(next.json()).toMatchObject({ status: 'suppressed' });
    expect(h.adapter.sent.length).toBe(before);

    const health = await json<{ totals: { bounced: number }; checks: { id: string; level: string }[] }>(
      await owner.request({ method: 'GET', url: '/v1/sending-health' }),
      200,
    );
    expect(health.totals.bounced).toBe(1);
    expect(health.checks.find((c) => c.id === 'dkim')?.level).toBe('green');
  });
});
