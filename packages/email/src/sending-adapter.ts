/**
 * Adaptador de envio (ADR-0009). O Amazon SES da plataforma é a única implementação de produção
 * (Fase 5); a interface existe para que outros provedores possam entrar no futuro sem refatoração.
 * Esta é a forma inicial do contrato e será detalhada na Fase 5.
 */

export interface EmailAddress {
  email: string;
  name?: string;
}

export interface OutgoingEmail {
  from: EmailAddress;
  to: readonly EmailAddress[];
  replyTo?: readonly EmailAddress[];
  subject: string;
  html: string;
  text: string;
  /** Cabeçalhos extras (ex.: List-Unsubscribe). */
  headers?: Readonly<Record<string, string>>;
}

/** Em nome de quem o envio acontece: define tenant e configuration set no SES. */
export interface SendingContext {
  tenantId: string;
  stream: 'transactional' | 'marketing';
}

export interface SendResult {
  /** Id devolvido pelo provedor; "enviado" só conta quando o provedor aceitou. */
  providerMessageId: string;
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
