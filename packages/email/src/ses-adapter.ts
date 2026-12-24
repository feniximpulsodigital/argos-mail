/**
 * Envio pelo Amazon SES (API v2) da plataforma: todo envio informa o tenant do SES e o configuration set
 * do cliente. O SES recusa se a identidade do "De" não estiver associada ao tenant (garantia da AWS,
 * além da validação no engine). Notas em docs/integracoes/aws-ses.md.
 */
import { SendEmailCommand, SESv2Client, type SendEmailCommandInput } from '@aws-sdk/client-sesv2';
import {
  formatAddress,
  SendError,
  type EmailAddress,
  type OutgoingEmail,
  type SendingAdapter,
  type SendingContext,
  type SendResult,
} from './sending-adapter.ts';

export interface SesAdapterOptions {
  region: string;
  /** Credencial IAM própria do silo (só envia pelas identidades e configuration set do cliente). */
  credentials?: { accessKeyId: string; secretAccessKey: string };
  tenantName: string;
  configurationSetName: string;
  /** Para testes: cliente já montado. */
  client?: Pick<SESv2Client, 'send'>;
}

/** Erros em que vale tentar de novo (cota, limite de taxa, falha interna). */
const RETRYABLE = new Set(['TooManyRequestsException', 'LimitExceededException', 'InternalServiceErrorException']);

/** Nome com acento vai em "encoded-word" (RFC 2047); o endereço fica como está. */
function sesAddress(address: EmailAddress): string {
  if (!address.name || /^[\x20-\x7e]*$/.test(address.name)) return formatAddress(address);
  const name = address.name.replace(/[\r\n]/g, ' ').trim();
  return `=?UTF-8?B?${Buffer.from(name, 'utf8').toString('base64')}?= <${address.email}>`;
}

/** Nomes do SES v2 para tags: letras, números, `_` e `-`. */
const tagValue = (value: string) => value.replace(/[^\w-]/g, '_').slice(0, 256);

export function sesRequest(email: OutgoingEmail, options: SesAdapterOptions): SendEmailCommandInput {
  return {
    FromEmailAddress: sesAddress(email.from),
    Destination: {
      ToAddresses: email.to.map(sesAddress),
      ...(email.cc?.length ? { CcAddresses: email.cc.map(sesAddress) } : {}),
      ...(email.bcc?.length ? { BccAddresses: email.bcc.map(sesAddress) } : {}),
    },
    ...(email.replyTo?.length ? { ReplyToAddresses: email.replyTo.map(sesAddress) } : {}),
    Content: {
      Simple: {
        Subject: { Data: email.subject, Charset: 'UTF-8' },
        Body: { Html: { Data: email.html, Charset: 'UTF-8' }, Text: { Data: email.text, Charset: 'UTF-8' } },
        ...(email.headers ? { Headers: Object.entries(email.headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
        ...(email.attachments?.length
          ? {
              Attachments: email.attachments.map((a) => ({
                FileName: a.filename,
                ContentType: a.contentType,
                RawContent: a.content,
                ContentDisposition:
                  (a.disposition ?? (a.contentId ? 'inline' : 'attachment')) === 'inline' ? 'INLINE' : 'ATTACHMENT',
                ...(a.contentId ? { ContentId: a.contentId } : {}),
              })),
            }
          : {}),
      },
    },
    ...(email.tags
      ? {
          EmailTags: Object.entries(email.tags).map(([Name, Value]) => ({
            Name: tagValue(Name),
            Value: tagValue(Value),
          })),
        }
      : {}),
    ConfigurationSetName: options.configurationSetName,
    TenantName: options.tenantName,
  };
}

export class SesSendingAdapter implements SendingAdapter {
  readonly provider = 'ses';
  readonly #client: Pick<SESv2Client, 'send'>;
  readonly #options: SesAdapterOptions;

  constructor(options: SesAdapterOptions) {
    this.#options = options;
    this.#client =
      options.client ??
      new SESv2Client({
        region: options.region,
        ...(options.credentials ? { credentials: options.credentials } : {}),
        maxAttempts: 1, // as novas tentativas ficam com a fila (com espera e circuit breaker)
      });
  }

  async send(email: OutgoingEmail, _context: SendingContext): Promise<SendResult> {
    if (email.to.length === 0) throw new SendError('NoRecipient', 'o email precisa de ao menos um destinatário', false);
    try {
      const result = await this.#client.send(new SendEmailCommand(sesRequest(email, this.#options)));
      if (!result.MessageId) throw new SendError('NoMessageId', 'o SES não devolveu o id da mensagem', true);
      return { providerMessageId: result.MessageId };
    } catch (error) {
      if (error instanceof SendError) throw error;
      const name = error instanceof Error ? error.name : 'Unknown';
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      const retryable = RETRYABLE.has(name) || status === undefined || status >= 500;
      throw new SendError(name, error instanceof Error ? error.message : 'falha no SES', retryable);
    }
  }
}
