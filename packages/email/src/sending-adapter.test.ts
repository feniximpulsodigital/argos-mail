import { describe, expect, it } from 'vitest';
import { MemorySendingAdapter, type OutgoingEmail } from './sending-adapter.ts';

const email: OutgoingEmail = {
  from: { email: 'contato@example.com', name: 'Loja Exemplo' },
  to: [{ email: 'cliente@example.org' }],
  subject: 'Bem-vindo',
  html: '<p>Olá</p>',
  text: 'Olá',
};

describe('MemorySendingAdapter', () => {
  it('captura o email com o contexto do tenant', async () => {
    const adapter = new MemorySendingAdapter();
    const result = await adapter.send(email, { tenantId: 't1', stream: 'transactional' });
    expect(result.providerMessageId).toBe('memory-1');
    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0]?.context.stream).toBe('transactional');
  });

  it('recusa email sem destinatário', async () => {
    const adapter = new MemorySendingAdapter();
    await expect(adapter.send({ ...email, to: [] }, { tenantId: 't1', stream: 'marketing' })).rejects.toThrow();
  });
});
