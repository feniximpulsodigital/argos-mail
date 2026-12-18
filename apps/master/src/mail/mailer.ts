/**
 * Emails da própria plataforma (boas-vindas, alertas). Em dev vão para o Mailpit pelo SMTP local;
 * em produção, pelo SMTP do SES com configuration set próprio da plataforma (seção 3.8, Fase 5).
 */
import nodemailer, { type Transporter } from 'nodemailer';

export interface PlatformEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(email: PlatformEmail): Promise<void>;
}

export class SmtpMailer implements Mailer {
  readonly #transport: Transporter;
  readonly #from: string;

  constructor(smtpUrl: string, from: string) {
    this.#transport = nodemailer.createTransport(smtpUrl);
    this.#from = from;
  }

  async send(email: PlatformEmail): Promise<void> {
    await this.#transport.sendMail({ from: this.#from, ...email });
  }
}

/** Guarda os emails em memória (testes). */
export class MemoryMailer implements Mailer {
  readonly sent: PlatformEmail[] = [];

  send(email: PlatformEmail): Promise<void> {
    this.sent.push(email);
    return Promise.resolve();
  }
}
