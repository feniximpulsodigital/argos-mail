/**
 * Mensagens do Amazon SNS (eventos do SES entregues por HTTPS ao engine): leitura, validação da
 * assinatura e do tópico. Regras em docs/integracoes/aws-ses.md.
 */
import { createPublicKey, createVerify, X509Certificate, type KeyObject } from 'node:crypto';

export type SnsMessageType = 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';

export interface SnsMessage {
  Type: SnsMessageType;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: '1' | '2';
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
  UnsubscribeURL?: string;
}

export class SnsValidationError extends Error {
  override readonly name = 'SnsValidationError';
}

const NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const;
const CONFIRMATION_FIELDS = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'] as const;

/** Só certificados servidos pelo próprio SNS, por HTTPS (ex.: https://sns.sa-east-1.amazonaws.com/...pem). */
export function isTrustedSnsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)
  );
}

export function parseSnsMessage(body: unknown): SnsMessage {
  const value = typeof body === 'string' ? (JSON.parse(body) as unknown) : body;
  if (typeof value !== 'object' || value === null) throw new SnsValidationError('Corpo do SNS inválido.');
  const record = value as Record<string, unknown>;
  const text = (key: string, required = true): string | undefined => {
    const item = record[key];
    if (typeof item === 'string') return item;
    if (required) throw new SnsValidationError(`Campo ${key} ausente.`);
    return undefined;
  };
  const type = text('Type');
  if (type !== 'Notification' && type !== 'SubscriptionConfirmation' && type !== 'UnsubscribeConfirmation') {
    throw new SnsValidationError('Tipo de mensagem SNS desconhecido.');
  }
  const version = text('SignatureVersion');
  if (version !== '1' && version !== '2') throw new SnsValidationError('Versão de assinatura não suportada.');
  const message: SnsMessage = {
    Type: type,
    MessageId: text('MessageId') ?? '',
    TopicArn: text('TopicArn') ?? '',
    Message: text('Message') ?? '',
    Timestamp: text('Timestamp') ?? '',
    SignatureVersion: version,
    Signature: text('Signature') ?? '',
    SigningCertURL: text('SigningCertURL') ?? '',
  };
  for (const key of ['Subject', 'SubscribeURL', 'Token', 'UnsubscribeURL'] as const) {
    const item = text(key, false);
    if (item !== undefined) message[key] = item;
  }
  if (type !== 'Notification' && (message.SubscribeURL === undefined || message.Token === undefined)) {
    throw new SnsValidationError('Confirmação sem SubscribeURL ou Token.');
  }
  return message;
}

/** Texto assinado: pares "chave\nvalor\n" na ordem alfabética das chaves; opcionais só se presentes. */
export function snsStringToSign(message: SnsMessage): string {
  const fields = message.Type === 'Notification' ? NOTIFICATION_FIELDS : CONFIRMATION_FIELDS;
  let out = '';
  for (const field of fields) {
    const value = message[field];
    if (value === undefined) continue;
    out += `${field}\n${value}\n`;
  }
  return out;
}

export type CertificateFetcher = (url: string) => Promise<string>;

/** Baixa o certificado PEM (com cache em memória: o SNS reutiliza o mesmo por muito tempo). */
export function cachedCertificateFetcher(fetcher: typeof fetch = fetch, max = 20): CertificateFetcher {
  const cache = new Map<string, Promise<string>>();
  return (url) => {
    const hit = cache.get(url);
    if (hit) return hit;
    const pending = fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(5000) }).then(async (response) => {
      if (!response.ok) throw new SnsValidationError(`Certificado do SNS indisponível (${String(response.status)}).`);
      return response.text();
    });
    pending.catch(() => cache.delete(url));
    if (cache.size >= max) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(url, pending);
    return pending;
  };
}

function publicKeyFrom(pem: string): KeyObject {
  return pem.includes('BEGIN CERTIFICATE') ? new X509Certificate(pem).publicKey : createPublicKey(pem);
}

export interface SnsVerifierOptions {
  /** Tópicos aceitos (o do cliente); qualquer outro é recusado. */
  topicArns: readonly string[];
  fetchCertificate?: CertificateFetcher;
  /** Para testes: aceita URL de certificado fora do SNS. */
  trustCertificateUrl?: (url: string) => boolean;
}

export class SnsVerifier {
  readonly #topics: ReadonlySet<string>;
  readonly #fetch: CertificateFetcher;
  readonly #trusted: (url: string) => boolean;

  constructor(options: SnsVerifierOptions) {
    this.#topics = new Set(options.topicArns);
    this.#fetch = options.fetchCertificate ?? cachedCertificateFetcher();
    this.#trusted = options.trustCertificateUrl ?? isTrustedSnsUrl;
  }

  /** Lê e valida; lança `SnsValidationError` se algo não confere. */
  async verify(body: unknown): Promise<SnsMessage> {
    const message = parseSnsMessage(body);
    if (!this.#topics.has(message.TopicArn)) throw new SnsValidationError('Tópico SNS inesperado.');
    if (!this.#trusted(message.SigningCertURL)) throw new SnsValidationError('Certificado fora do domínio do SNS.');
    if (message.SubscribeURL !== undefined && !this.#trusted(message.SubscribeURL)) {
      throw new SnsValidationError('SubscribeURL fora do domínio do SNS.');
    }
    const key = publicKeyFrom(await this.#fetch(message.SigningCertURL));
    const verifier = createVerify(message.SignatureVersion === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
    verifier.update(snsStringToSign(message), 'utf8');
    if (!verifier.verify(key, message.Signature, 'base64')) throw new SnsValidationError('Assinatura SNS inválida.');
    return message;
  }
}
