import type { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { describe, expect, it } from 'vitest';
import { SendError } from './sending-adapter.ts';
import { SesSendingAdapter } from './ses-adapter.ts';

const options = { region: 'sa-east-1', tenantName: 'argos-loja', configurationSetName: 'argos-loja' };

function adapterWith(respond: (input: SendEmailCommand['input']) => unknown) {
  const calls: SendEmailCommand['input'][] = [];
  const adapter = new SesSendingAdapter({
    ...options,
    client: {
      send: ((command: SendEmailCommand) => {
        calls.push(command.input);
        return Promise.resolve().then(() => respond(command.input));
      }) as never,
    },
  });
  return { adapter, calls };
}

const email = {
  from: { email: 'contato@loja.test', name: 'Loja "Exemplo"' },
  to: [{ email: 'ana@cliente.test', name: 'Ana' }],
  bcc: [{ email: 'copia@loja.test' }],
  subject: 'Seu pedido',
  html: '<p>Olá</p><img src="cid:qr">',
  text: 'Olá',
  headers: { 'List-Unsubscribe': '<https://loja.test/u>' },
  attachments: [{ filename: 'qr.png', contentType: 'image/png', content: new Uint8Array([1, 2]), contentId: 'qr' }],
  tags: { argos_message_id: '0193-abc' },
};

describe('SesSendingAdapter', () => {
  it('envia sempre com o tenant e o configuration set do cliente, anexos inline e tags', async () => {
    const { adapter, calls } = adapterWith(() => ({ MessageId: 'ses-1' }));
    await expect(adapter.send(email, { tenantId: 't', stream: 'transactional' })).resolves.toEqual({
      providerMessageId: 'ses-1',
    });
    const input = calls[0];
    expect(input).toMatchObject({
      TenantName: 'argos-loja',
      ConfigurationSetName: 'argos-loja',
      FromEmailAddress: '"Loja  Exemplo" <contato@loja.test>',
      Destination: { ToAddresses: ['"Ana" <ana@cliente.test>'], BccAddresses: ['copia@loja.test'] },
      EmailTags: [{ Name: 'argos_message_id', Value: '0193-abc' }],
    });
    expect(input?.Content?.Simple?.Attachments?.[0]).toMatchObject({ ContentId: 'qr', ContentDisposition: 'INLINE' });
    expect(input?.Content?.Simple?.Headers).toEqual([{ Name: 'List-Unsubscribe', Value: '<https://loja.test/u>' }]);
  });

  it('codifica nome com acento (RFC 2047)', async () => {
    const { adapter, calls } = adapterWith(() => ({ MessageId: 'ses-2' }));
    await adapter.send(
      { ...email, from: { email: 'oi@loja.test', name: 'Ação Ltda' } },
      { tenantId: 't', stream: 'marketing' },
    );
    expect(calls[0]?.FromEmailAddress).toBe(
      `=?UTF-8?B?${Buffer.from('Ação Ltda').toString('base64')}?= <oi@loja.test>`,
    );
  });

  it('classifica os erros: cota e 5xx tentam de novo; rejeição não', async () => {
    const fail = (name: string, status: number) => () => {
      throw Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    };
    const throttled = await adapterWith(fail('TooManyRequestsException', 429))
      .adapter.send(email, { tenantId: 't', stream: 'marketing' })
      .catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(SendError);
    expect(throttled).toMatchObject({ code: 'TooManyRequestsException', retryable: true });
    const rejected = await adapterWith(fail('MessageRejected', 400))
      .adapter.send(email, { tenantId: 't', stream: 'marketing' })
      .catch((e: unknown) => e);
    expect(rejected).toMatchObject({ code: 'MessageRejected', retryable: false });
    const paused = await adapterWith(fail('SendingPausedException', 400))
      .adapter.send(email, { tenantId: 't', stream: 'marketing' })
      .catch((e: unknown) => e);
    expect(paused).toMatchObject({ retryable: false });
  });
});
