import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isTrustedSnsUrl, snsStringToSign, SnsVerifier, type SnsMessage } from './sns.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const TOPIC = 'arn:aws:sns:sa-east-1:123456789012:argos-cliente-events';
const CERT_URL = 'https://sns.sa-east-1.amazonaws.com/SimpleNotificationService-abc.pem';

function signed(message: Omit<SnsMessage, 'Signature'>, version: '1' | '2' = '2'): SnsMessage {
  const draft: SnsMessage = { ...message, SignatureVersion: version, Signature: '' };
  const signer = createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
  signer.update(snsStringToSign(draft));
  return { ...draft, Signature: signer.sign(privateKey, 'base64') };
}

const base = {
  Type: 'Notification' as const,
  MessageId: '1c8b9b4e-0000-4000-8000-000000000001',
  TopicArn: TOPIC,
  Message: JSON.stringify({ eventType: 'Bounce' }),
  Timestamp: '2026-12-24T12:00:00.000Z',
  SignatureVersion: '2' as const,
  SigningCertURL: CERT_URL,
};

const verifier = new SnsVerifier({ topicArns: [TOPIC], fetchCertificate: () => Promise.resolve(publicPem) });

describe('SNS', () => {
  it('monta o texto assinado em ordem alfabética, com Subject só se existir', () => {
    expect(snsStringToSign({ ...base, Signature: '' })).toBe(
      `Message\n${base.Message}\nMessageId\n${base.MessageId}\nTimestamp\n${base.Timestamp}\nTopicArn\n${TOPIC}\nType\nNotification\n`,
    );
    expect(snsStringToSign({ ...base, Subject: 'Assunto', Signature: '' })).toContain('MessageId\n');
    expect(snsStringToSign({ ...base, Subject: 'Assunto', Signature: '' })).toContain(
      `\nSubject\nAssunto\nTimestamp\n`,
    );
  });

  it('aceita assinatura válida (versões 1 e 2) e recusa a adulterada', async () => {
    await expect(verifier.verify(JSON.stringify(signed(base)))).resolves.toMatchObject({ Type: 'Notification' });
    await expect(verifier.verify(signed(base, '1'))).resolves.toMatchObject({ MessageId: base.MessageId });
    const tampered = { ...signed(base), Message: JSON.stringify({ eventType: 'Delivery' }) };
    await expect(verifier.verify(tampered)).rejects.toThrow('Assinatura SNS inválida.');
  });

  it('recusa tópico de outro cliente e certificado fora do SNS', async () => {
    await expect(verifier.verify(signed({ ...base, TopicArn: `${TOPIC}-outro` }))).rejects.toThrow('Tópico');
    await expect(
      verifier.verify(signed({ ...base, SigningCertURL: 'https://sns.sa-east-1.amazonaws.com.evil.test/x.pem' })),
    ).rejects.toThrow('Certificado');
  });

  it('valida a confirmação de assinatura com SubscribeURL e Token', async () => {
    const confirmation = signed({
      ...base,
      Type: 'SubscriptionConfirmation',
      Message: 'You have chosen to subscribe',
      SubscribeURL: 'https://sns.sa-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
      Token: 'abc',
    });
    await expect(verifier.verify(confirmation)).resolves.toMatchObject({ Token: 'abc' });
    await expect(verifier.verify({ ...confirmation, Token: 'outro' })).rejects.toThrow('Assinatura');
  });

  it('só confia em https://sns.<região>.amazonaws.com', () => {
    expect(isTrustedSnsUrl(CERT_URL)).toBe(true);
    expect(isTrustedSnsUrl('http://sns.sa-east-1.amazonaws.com/a.pem')).toBe(false);
    expect(isTrustedSnsUrl('https://sns.sa-east-1.amazonaws.com:8443/a.pem')).toBe(false);
    expect(isTrustedSnsUrl('https://evil.test/sns.sa-east-1.amazonaws.com')).toBe(false);
  });
});
