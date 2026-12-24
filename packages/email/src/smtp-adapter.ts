/**
 * Adaptador SMTP. Só para desenvolvimento e testes (Mailpit): em produção o envio é sempre pelo SES
 * da plataforma (ADR-0009). Usado pelo engine para os emails de sistema do silo (código de acesso,
 * convite, confirmação de inscrição) até o adaptador do SES chegar na Fase 5.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import type { EmailAddress, OutgoingEmail, SendingAdapter, SendingContext, SendResult } from './sending-adapter.ts';

function format(address: EmailAddress): string {
  return address.name ? `"${address.name.replaceAll('"', "'")}" <${address.email}>` : address.email;
}

export class SmtpSendingAdapter implements SendingAdapter {
  readonly provider = 'smtp';
  readonly #transport: Transporter;

  constructor(smtpUrl: string) {
    this.#transport = nodemailer.createTransport(smtpUrl);
  }

  async send(email: OutgoingEmail, context: SendingContext): Promise<SendResult> {
    if (email.to.length === 0) throw new Error('o email precisa de ao menos um destinatário');
    const info = await this.#transport.sendMail({
      from: format(email.from),
      to: email.to.map(format),
      ...(email.replyTo ? { replyTo: email.replyTo.map(format) } : {}),
      subject: email.subject,
      html: email.html,
      text: email.text,
      headers: { ...email.headers, 'X-Argos-Stream': context.stream, 'X-Argos-Tenant': context.tenantId },
    });
    return { providerMessageId: info.messageId };
  }
}
