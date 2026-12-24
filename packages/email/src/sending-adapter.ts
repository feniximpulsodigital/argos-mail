/**
 * Adaptador de envio (ADR-0009). O Amazon SES da plataforma é a única implementação de produção
 * (Fase 5); a interface existe para que outros provedores possam entrar no futuro sem refatoração.
 */

export interface EmailAddress {
  email: string;
  name?: string;
}

export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  /** Anexo inline (ex.: QR code referenciado por `cid:<contentId>` no HTML). */
  contentId?: string;
  disposition?: 'attachment' | 'inline';
}

export interface OutgoingEmail {
  from: EmailAddress;
  to: readonly EmailAddress[];
  cc?: readonly EmailAddress[];
  bcc?: readonly EmailAddress[];
  replyTo?: readonly EmailAddress[];
  subject: string;
  html: string;
  text: string;
  /** Cabeçalhos extras (ex.: List-Unsubscribe). */
  headers?: Readonly<Record<string, string>>;
  attachments?: readonly EmailAttachment[];
  /** Etiquetas que voltam nos eventos do provedor (id da mensagem, workspace). */
  tags?: Readonly<Record<string, string>>;
}

/** Em nome de quem o envio acontece (no SES, o tenant e o configuration set vêm da configuração do silo). */
export interface SendingContext {
  tenantId: string;
  stream: 'transactional' | 'marketing' | 'system';
}

export interface SendResult {
  /** Id devolvido pelo provedor; "enviado" só conta quando o provedor aceitou. */
  providerMessageId: string;
}

/** Falha de envio classificada: `retryable` indica que vale tentar de novo (cota, 5xx, rede). */
export class SendError extends Error {
  override readonly name = 'SendError';
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

export function formatAddress(address: EmailAddress): string {
  if (!address.name) return address.email;
  const name = address.name.replace(/["\\\r\n]/g, ' ').trim();
  return `"${name}" <${address.email}>`;
}

export interface SendingAdapter {
  readonly provider: string;
  send(email: OutgoingEmail, context: SendingContext): Promise<SendResult>;
}

export interface CapturedEmail {
  email: OutgoingEmail;
  context: SendingContext;
  providerMessageId: string;
}

/** Adaptador em memória, para testes. */
export class MemorySendingAdapter implements SendingAdapter {
  readonly provider = 'memory';
  readonly sent: CapturedEmail[] = [];

  send(email: OutgoingEmail, context: SendingContext): Promise<SendResult> {
    if (email.to.length === 0) return Promise.reject(new Error('o email precisa de ao menos um destinatário'));
    const providerMessageId = `memory-${String(this.sent.length + 1)}`;
    this.sent.push({ email, context, providerMessageId });
    return Promise.resolve({ providerMessageId });
  }
}
