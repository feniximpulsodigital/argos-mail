/**
 * Adaptador SMTP. Só para desenvolvimento e testes (Mailpit): em produção o envio é sempre pelo SES
 * da plataforma (ADR-0009). Usado pelo engine para os emails de sistema do silo (código de acesso,
 * convite, confirmação de inscrição) e por todos os envios quando o silo roda sem SES (dev).
 */
import nodemailer, { type Transporter } from 'nodemailer';
import {
  formatAddress as format,
  type OutgoingEmail,
  type SendingAdapter,
  type SendingContext,
  type SendResult,
} from './sending-adapter.ts';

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
      ...(email.cc ? { cc: email.cc.map(format) } : {}),
      ...(email.bcc ? { bcc: email.bcc.map(format) } : {}),
      ...(email.replyTo ? { replyTo: email.replyTo.map(format) } : {}),
      ...(email.attachments
        ? {
            attachments: email.attachments.map((a) => ({
              filename: a.filename,
              contentType: a.contentType,
              content: Buffer.from(a.content),
              ...(a.contentId ? { cid: a.contentId } : {}),
              contentDisposition: a.disposition ?? (a.contentId ? 'inline' : 'attachment'),
            })),
          }
        : {}),
      subject: email.subject,
      html: email.html,
      text: email.text,
      headers: {
        ...email.headers,
        'X-Argos-Stream': context.stream,
        'X-Argos-Tenant': context.tenantId,
        ...Object.fromEntries(Object.entries(email.tags ?? {}).map(([k, v]) => [`X-Argos-Tag-${k}`, v])),
      },
    });
    return { providerMessageId: info.messageId };
  }
}
