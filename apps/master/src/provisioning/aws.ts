import { createHash } from 'node:crypto';
import {
  AlreadyExistsException,
  CreateConfigurationSetCommand,
  CreateConfigurationSetEventDestinationCommand,
  CreateEmailIdentityCommand,
  CreateTenantCommand,
  CreateTenantResourceAssociationCommand,
  DeleteConfigurationSetCommand,
  DeleteEmailIdentityCommand,
  DeleteTenantCommand,
  GetEmailIdentityCommand,
  NotFoundException,
  PutConfigurationSetSendingOptionsCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SESv2Client,
  type DkimAttributes,
} from '@aws-sdk/client-sesv2';
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  SetTopicAttributesCommand,
  SNSClient,
  SubscribeCommand,
} from '@aws-sdk/client-sns';
import {
  CreateAccessKeyCommand,
  CreateUserCommand,
  DeleteAccessKeyCommand,
  DeleteUserCommand,
  DeleteUserPolicyCommand,
  EntityAlreadyExistsException,
  IAMClient,
  ListAccessKeysCommand,
  NoSuchEntityException,
  PutUserPolicyCommand,
} from '@aws-sdk/client-iam';
import type { DnsRecord, IdentityStatus } from '@argos/shared/internal-api';

/**
 * Recursos AWS por cliente (seção 3.8 e ADR-0009): tenant do SES, configuration set (com destino de
 * eventos no SNS), tópico SNS e um usuário IAM do silo, que só pode enviar pelos domínios do próprio
 * cliente. Fatos da API conferidos em docs/integracoes/aws-ses.md.
 */
export interface SiloCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface TenantAwsResources {
  region: string;
  sesTenantName: string;
  configurationSetName: string;
  snsTopicArn: string | null;
  /** Só vem quando uma chave nova foi criada; o master cifra antes de guardar. */
  credentials: SiloCredentials | null;
}

export interface DomainIdentity {
  domain: string;
  mailFromDomain: string;
  region: string;
  records: DnsRecord[];
}

export interface DomainIdentityStatus {
  domain: string;
  verifiedForSending: boolean;
  dkimStatus: IdentityStatus;
  mailFromStatus: IdentityStatus;
}

export interface AwsProvisioner {
  readonly fake: boolean;
  readonly region: string;
  /** Idempotente. `needsCredentials`: o master não tem chave guardada (cria uma nova, revogando as antigas). */
  ensureTenantResources(slug: string, options: { needsCredentials: boolean }): Promise<TenantAwsResources>;
  /** Assina o tópico SNS no endpoint do engine (depois do health; risco 1 do plano). */
  ensureEventSubscription(slug: string, endpointUrl: string): Promise<void>;
  deleteTenantResources(slug: string): Promise<void>;
  /** Cria a identidade (Easy DKIM + MAIL FROM), associa ao tenant e libera o domínio na política do silo. */
  createDomainIdentity(slug: string, domain: string, allDomains: readonly string[]): Promise<DomainIdentity>;
  domainStatus(domain: string): Promise<DomainIdentityStatus>;
  deleteDomainIdentity(slug: string, domain: string, remainingDomains: readonly string[]): Promise<void>;
  /** Pausa ou retoma todo o envio do cliente (configuration set). */
  setSendingEnabled(slug: string, enabled: boolean): Promise<void>;
}

export const MAIL_FROM_SUBDOMAIN = 'envio';

export function resourceNameFor(slug: string): string {
  return `argos-${slug}`;
}

/** Registros que o cliente publica no DNS (DKIM, MAIL FROM e uma DMARC inicial em `p=none`). */
export function dnsRecordsFor(input: {
  domain: string;
  region: string;
  dkimTokens: readonly string[];
  signingHostedZone: string;
}): DnsRecord[] {
  const mailFrom = `${MAIL_FROM_SUBDOMAIN}.${input.domain}`;
  return [
    ...input.dkimTokens.map((token): DnsRecord => ({
      purpose: 'dkim',
      type: 'CNAME',
      name: `${token}._domainkey.${input.domain}`,
      value: `${token}.${input.signingHostedZone}`,
    })),
    {
      purpose: 'mail_from_mx',
      type: 'MX',
      name: mailFrom,
      value: `feedback-smtp.${input.region}.amazonses.com`,
      priority: 10,
    },
    { purpose: 'mail_from_spf', type: 'TXT', name: mailFrom, value: 'v=spf1 include:amazonses.com ~all' },
    { purpose: 'dmarc', type: 'TXT', name: `_dmarc.${input.domain}`, value: 'v=DMARC1; p=none;' },
  ];
}

function toStatus(value: string | undefined): IdentityStatus {
  switch (value) {
    case 'SUCCESS':
      return 'success';
    case 'FAILED':
      return 'failed';
    case 'TEMPORARY_FAILURE':
      return 'temporary_failure';
    case 'PENDING':
      return 'pending';
    default:
      return 'not_started';
  }
}

// ---------------------------------------------------------------------------------------------
// Fake (dev e testes): não chama a AWS

/** Devolve nomes e tokens determinísticos e registra as chamadas. Domínios verificam na 1ª checagem. */
export class FakeAwsProvisioner implements AwsProvisioner {
  readonly fake = true;
  readonly region = 'sa-east-1';
  readonly calls: string[] = [];
  /** Domínios que continuam pendentes (para testar a espera pelo DNS). */
  readonly pendingDomains = new Set<string>();
  readonly identities = new Set<string>();
  readonly pausedSlugs = new Set<string>();

  ensureTenantResources(slug: string): Promise<TenantAwsResources> {
    this.calls.push(`ensure:${slug}`);
    const name = resourceNameFor(slug);
    return Promise.resolve({
      region: this.region,
      sesTenantName: name,
      configurationSetName: name,
      snsTopicArn: null,
      credentials: null,
    });
  }

  ensureEventSubscription(slug: string, endpointUrl: string): Promise<void> {
    this.calls.push(`subscribe:${slug}:${endpointUrl}`);
    return Promise.resolve();
  }

  deleteTenantResources(slug: string): Promise<void> {
    this.calls.push(`delete:${slug}`);
    return Promise.resolve();
  }

  createDomainIdentity(slug: string, domain: string): Promise<DomainIdentity> {
    this.calls.push(`identity:${slug}:${domain}`);
    this.identities.add(domain);
    const seed = createHash('sha256').update(domain).digest('hex');
    const tokens = [0, 1, 2].map((index) => seed.slice(index * 16, index * 16 + 16));
    return Promise.resolve({
      domain,
      mailFromDomain: `${MAIL_FROM_SUBDOMAIN}.${domain}`,
      region: this.region,
      records: dnsRecordsFor({
        domain,
        region: this.region,
        dkimTokens: tokens,
        signingHostedZone: 'dkim.amazonses.com',
      }),
    });
  }

  domainStatus(domain: string): Promise<DomainIdentityStatus> {
    const status: IdentityStatus = !this.identities.has(domain)
      ? 'not_started'
      : this.pendingDomains.has(domain)
        ? 'pending'
        : 'success';
    return Promise.resolve({
      domain,
      verifiedForSending: status === 'success',
      dkimStatus: status,
      mailFromStatus: status,
    });
  }

  deleteDomainIdentity(slug: string, domain: string): Promise<void> {
    this.calls.push(`identity-delete:${slug}:${domain}`);
    this.identities.delete(domain);
    return Promise.resolve();
  }

  setSendingEnabled(slug: string, enabled: boolean): Promise<void> {
    this.calls.push(`sending:${slug}:${String(enabled)}`);
    if (enabled) this.pausedSlugs.delete(slug);
    else this.pausedSlugs.add(slug);
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------------------------
// AWS real (SDK v3)

export interface AwsSesProvisionerOptions {
  region: string;
  accountId: string;
  /** Clientes injetáveis em teste; por padrão usam a cadeia de credenciais do SDK (env do master). */
  ses?: SESv2Client;
  sns?: SNSClient;
  iam?: IAMClient;
}

const EVENT_DESTINATION = 'argos-events';
const SILO_POLICY = 'argos-silo-sending';

async function ignoring<T>(
  promise: Promise<T>,
  ...errors: (abstract new (...args: never[]) => Error)[]
): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (errors.some((type) => error instanceof type)) return null;
    throw error;
  }
}

export class AwsSesProvisioner implements AwsProvisioner {
  readonly fake = false;
  readonly region: string;
  readonly #accountId: string;
  readonly #ses: SESv2Client;
  readonly #sns: SNSClient;
  readonly #iam: IAMClient;

  constructor(options: AwsSesProvisionerOptions) {
    this.region = options.region;
    this.#accountId = options.accountId;
    this.#ses = options.ses ?? new SESv2Client({ region: options.region });
    this.#sns = options.sns ?? new SNSClient({ region: options.region });
    this.#iam = options.iam ?? new IAMClient({ region: options.region });
  }

  #arn(kind: 'identity' | 'configuration-set', name: string): string {
    return `arn:aws:ses:${this.region}:${this.#accountId}:${kind}/${name}`;
  }

  #topicArn(name: string): string {
    return `arn:aws:sns:${this.region}:${this.#accountId}:${name}`;
  }

  async ensureTenantResources(slug: string, options: { needsCredentials: boolean }): Promise<TenantAwsResources> {
    const name = resourceNameFor(slug);
    await ignoring(this.#ses.send(new CreateTenantCommand({ TenantName: name })), AlreadyExistsException);
    await ignoring(
      this.#ses.send(new CreateConfigurationSetCommand({ ConfigurationSetName: name })),
      AlreadyExistsException,
    );
    await ignoring(
      this.#ses.send(
        new CreateTenantResourceAssociationCommand({
          TenantName: name,
          ResourceArn: this.#arn('configuration-set', name),
        }),
      ),
      AlreadyExistsException,
    );

    // CreateTopic é idempotente para o mesmo nome. Só tópico Standard (o SES não aceita FIFO).
    const topic = await this.#sns.send(new CreateTopicCommand({ Name: name }));
    const topicArn = topic.TopicArn ?? this.#topicArn(name);
    await this.#sns.send(
      new SetTopicAttributesCommand({
        TopicArn: topicArn,
        AttributeName: 'Policy',
        AttributeValue: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'ses.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: topicArn,
              Condition: {
                StringEquals: {
                  'AWS:SourceAccount': this.#accountId,
                  'AWS:SourceArn': this.#arn('configuration-set', name),
                },
              },
            },
          ],
        }),
      }),
    );
    await ignoring(
      this.#ses.send(
        new CreateConfigurationSetEventDestinationCommand({
          ConfigurationSetName: name,
          EventDestinationName: EVENT_DESTINATION,
          EventDestination: {
            Enabled: true,
            MatchingEventTypes: [
              'SEND',
              'DELIVERY',
              'BOUNCE',
              'COMPLAINT',
              'REJECT',
              'DELIVERY_DELAY',
              'RENDERING_FAILURE',
            ],
            SnsDestination: { TopicArn: topicArn },
          },
        }),
      ),
      AlreadyExistsException,
    );

    await ignoring(this.#iam.send(new CreateUserCommand({ UserName: name })), EntityAlreadyExistsException);
    await this.#putSendingPolicy(slug, []);
    let credentials: SiloCredentials | null = null;
    if (options.needsCredentials) {
      // No máximo 2 chaves por usuário: revoga as antigas (ninguém mais as tem) antes de criar a nova.
      const keys = await this.#iam.send(new ListAccessKeysCommand({ UserName: name }));
      for (const key of keys.AccessKeyMetadata ?? []) {
        if (key.AccessKeyId) {
          await this.#iam.send(new DeleteAccessKeyCommand({ UserName: name, AccessKeyId: key.AccessKeyId }));
        }
      }
      const created = await this.#iam.send(new CreateAccessKeyCommand({ UserName: name }));
      const accessKeyId = created.AccessKey?.AccessKeyId;
      const secretAccessKey = created.AccessKey?.SecretAccessKey;
      if (!accessKeyId || !secretAccessKey) throw new Error('a AWS não devolveu a chave de acesso do silo');
      credentials = { accessKeyId, secretAccessKey };
    }
    return { region: this.region, sesTenantName: name, configurationSetName: name, snsTopicArn: topicArn, credentials };
  }

  /**
   * O silo só envia pelos domínios do próprio cliente e pelo próprio configuration set. O recurso de
   * tenant fica com curinga: o SES confere em cada envio se a identidade e o configuration set estão
   * associados ao tenant informado (docs/integracoes/aws-ses.md, pendência sobre a chave de condição).
   */
  async #putSendingPolicy(slug: string, domains: readonly string[]): Promise<void> {
    const name = resourceNameFor(slug);
    const resources = [
      this.#arn('configuration-set', name),
      ...domains.map((domain) => this.#arn('identity', domain)),
      `arn:aws:ses:${this.region}:${this.#accountId}:tenant/*`,
    ];
    await this.#iam.send(
      new PutUserPolicyCommand({
        UserName: name,
        PolicyName: SILO_POLICY,
        PolicyDocument: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: domains.length > 0 ? 'Allow' : 'Deny',
              Action: ['ses:SendEmail', 'ses:SendRawEmail'],
              Resource: resources,
            },
          ],
        }),
      }),
    );
  }

  async ensureEventSubscription(slug: string, endpointUrl: string): Promise<void> {
    // Subscribe é idempotente para o mesmo endpoint; o engine confirma pela SubscribeURL assinada.
    await this.#sns.send(
      new SubscribeCommand({
        TopicArn: this.#topicArn(resourceNameFor(slug)),
        Protocol: 'https',
        Endpoint: endpointUrl,
        Attributes: { RawMessageDelivery: 'false' },
      }),
    );
  }

  async deleteTenantResources(slug: string): Promise<void> {
    const name = resourceNameFor(slug);
    const keys = await ignoring(this.#iam.send(new ListAccessKeysCommand({ UserName: name })), NoSuchEntityException);
    for (const key of keys?.AccessKeyMetadata ?? []) {
      if (key.AccessKeyId) {
        await this.#iam.send(new DeleteAccessKeyCommand({ UserName: name, AccessKeyId: key.AccessKeyId }));
      }
    }
    await ignoring(
      this.#iam.send(new DeleteUserPolicyCommand({ UserName: name, PolicyName: SILO_POLICY })),
      NoSuchEntityException,
    );
    await ignoring(this.#iam.send(new DeleteUserCommand({ UserName: name })), NoSuchEntityException);
    await ignoring(
      this.#ses.send(new DeleteConfigurationSetCommand({ ConfigurationSetName: name })),
      NotFoundException,
    );
    await ignoring(this.#ses.send(new DeleteTenantCommand({ TenantName: name })), NotFoundException);
    await this.#sns.send(new DeleteTopicCommand({ TopicArn: this.#topicArn(name) }));
  }

  async createDomainIdentity(slug: string, domain: string, allDomains: readonly string[]): Promise<DomainIdentity> {
    const name = resourceNameFor(slug);
    const created = await ignoring(
      this.#ses.send(new CreateEmailIdentityCommand({ EmailIdentity: domain, ConfigurationSetName: name })),
      AlreadyExistsException,
    );
    const dkim: DkimAttributes | undefined =
      created?.DkimAttributes ??
      (await this.#ses.send(new GetEmailIdentityCommand({ EmailIdentity: domain }))).DkimAttributes;
    const mailFromDomain = `${MAIL_FROM_SUBDOMAIN}.${domain}`;
    await this.#ses.send(
      new PutEmailIdentityMailFromAttributesCommand({
        EmailIdentity: domain,
        MailFromDomain: mailFromDomain,
        BehaviorOnMxFailure: 'USE_DEFAULT_VALUE',
      }),
    );
    await ignoring(
      this.#ses.send(
        new CreateTenantResourceAssociationCommand({ TenantName: name, ResourceArn: this.#arn('identity', domain) }),
      ),
      AlreadyExistsException,
    );
    await this.#putSendingPolicy(slug, [...new Set([...allDomains, domain])]);
    return {
      domain,
      mailFromDomain,
      region: this.region,
      records: dnsRecordsFor({
        domain,
        region: this.region,
        dkimTokens: dkim?.Tokens ?? [],
        signingHostedZone: dkim?.SigningHostedZone ?? 'dkim.amazonses.com',
      }),
    };
  }

  async domainStatus(domain: string): Promise<DomainIdentityStatus> {
    const identity = await ignoring(
      this.#ses.send(new GetEmailIdentityCommand({ EmailIdentity: domain })),
      NotFoundException,
    );
    return {
      domain,
      verifiedForSending: identity?.VerifiedForSendingStatus ?? false,
      dkimStatus: toStatus(identity?.DkimAttributes?.Status),
      mailFromStatus: toStatus(identity?.MailFromAttributes?.MailFromDomainStatus),
    };
  }

  async deleteDomainIdentity(slug: string, domain: string, remainingDomains: readonly string[]): Promise<void> {
    await this.#putSendingPolicy(
      slug,
      remainingDomains.filter((item) => item !== domain),
    );
    // Apagar a identidade também desfaz a associação com o tenant.
    await ignoring(this.#ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain })), NotFoundException);
  }

  async setSendingEnabled(slug: string, enabled: boolean): Promise<void> {
    await this.#ses.send(
      new PutConfigurationSetSendingOptionsCommand({
        ConfigurationSetName: resourceNameFor(slug),
        SendingEnabled: enabled,
      }),
    );
  }
}
