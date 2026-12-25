/**
 * Domínios de envio da conta (seção 5.6): assistente em 3 passos. Cria a identidade no SES pelo
 * master (registro global: um domínio é de um só cliente), lê o DNS atual, mostra os registros e
 * verifica sozinho até ficar verde, avisando por email.
 */
import { CloudflareDns, CloudflareError, type CloudflareRecordResult } from './cloudflare.ts';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import {
  domainNameSchema,
  type DnsRecord,
  type SendingDomainResponse,
  type SendingDomainStatus,
} from '@argos/shared/internal-api';
import { HttpProblem, problems } from '@argos/server-kit';
import { and, asc, count, eq, inArray, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requirePermission } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { senders, sendingDomains, transactionalNotifications, users } from '../db/schema.ts';
import { systemEmails, type SystemMailer } from '../mail/system-mail.ts';
import type { UsageService } from '../usage/service.ts';
import { detectProvider, inspectDomain, isFreeEmailDomain, nameserverOwner, type DnsResolver } from './dns.ts';

export const domainInputSchema = z.object({ domain: domainNameSchema });
export const dnsInstructionsSchema = z.object({ email: z.email() });

/** Quem cria a identidade no SES e guarda o registro global: o master (ou um fake em dev/testes). */
export interface DomainRegistry {
  createSendingDomain(domain: string): Promise<SendingDomainResponse>;
  sendingDomainStatus(domain: string): Promise<SendingDomainStatus>;
  removeSendingDomain(domain: string): Promise<void>;
}

/** Registro local, sem master: tokens determinísticos e verificação imediata (dev sem master, testes). */
export class LocalDomainRegistry implements DomainRegistry {
  readonly pending = new Set<string>();
  readonly #owned = new Set<string>();
  /** Domínios "de outro cliente" (para testar a recusa). */
  readonly taken = new Set<string>();

  createSendingDomain(domain: string): Promise<SendingDomainResponse> {
    if (this.taken.has(domain)) {
      return Promise.reject(problems.conflict('Este domínio já está cadastrado por outra conta da plataforma.'));
    }
    this.#owned.add(domain);
    const mailFrom = `envio.${domain}`;
    const token = (index: number) => `${domain.replaceAll('.', '')}${String(index)}`.padEnd(32, 'x').slice(0, 32);
    return Promise.resolve({
      domain,
      mail_from_domain: mailFrom,
      region: 'sa-east-1',
      records: [
        ...[1, 2, 3].map((index): DnsRecord => ({
          purpose: 'dkim',
          type: 'CNAME',
          name: `${token(index)}._domainkey.${domain}`,
          value: `${token(index)}.dkim.amazonses.com`,
        })),
        {
          purpose: 'mail_from_mx',
          type: 'MX',
          name: mailFrom,
          value: 'feedback-smtp.sa-east-1.amazonses.com',
          priority: 10,
        },
        { purpose: 'mail_from_spf', type: 'TXT', name: mailFrom, value: 'v=spf1 include:amazonses.com ~all' },
        { purpose: 'dmarc', type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=none;' },
      ],
    });
  }

  sendingDomainStatus(domain: string): Promise<SendingDomainStatus> {
    const status = !this.#owned.has(domain) ? 'not_started' : this.pending.has(domain) ? 'pending' : 'success';
    return Promise.resolve({
      domain,
      verified_for_sending: status === 'success',
      dkim_status: status,
      mail_from_status: status,
    });
  }

  removeSendingDomain(domain: string): Promise<void> {
    this.#owned.delete(domain);
    return Promise.resolve();
  }
}

type DomainRow = typeof sendingDomains.$inferSelect;

export function serializeDomain(row: DomainRow) {
  const dns = row.dns;
  const provider = dns ? detectProvider(dns.nameservers) : null;
  // DMARC: se o domínio já tem, mantém o dele (nunca sugerimos um segundo registro).
  const records = row.records.filter((record) => !(record.purpose === 'dmarc' && dns?.dmarc));
  return {
    id: row.id,
    domain: row.domain,
    mail_from_domain: row.mailFromDomain,
    status: row.status,
    dkim_status: row.dkimStatus,
    mail_from_status: row.mailFromStatus,
    records,
    dns: dns
      ? {
          nameservers: dns.nameservers,
          provider: provider?.name ?? null,
          provider_id: provider?.id ?? null,
          /** Quando o NS é desconhecido: o domínio do provedor, para "envie as instruções para eles". */
          provider_hint: provider ? null : nameserverOwner(dns.nameservers),
          mx: dns.mx,
          spf: dns.spf,
          dmarc: dns.dmarc,
          checked_at: dns.checkedAt,
        }
      : null,
    verified_at: row.verifiedAt?.toISOString() ?? null,
    last_checked_at: row.lastCheckedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

export interface DomainsDeps {
  db: Database;
  clock: Clock;
  registry: DomainRegistry | null;
  resolver: DnsResolver;
  mailer: SystemMailer;
  usage: UsageService;
  publicUrl: string;
  /** `fetch` da API da Cloudflare (testes). */
  cloudflareFetch?: typeof fetch;
}

export const cloudflareSetupSchema = z.object({ api_token: z.string().trim().min(20).max(200) });

export class DomainsService {
  readonly #deps: DomainsDeps;

  constructor(deps: DomainsDeps) {
    this.#deps = deps;
  }

  #registry(): DomainRegistry {
    if (!this.#deps.registry) {
      throw problems.serviceUnavailable('O envio ainda não está configurado para esta conta. Fale com o suporte.');
    }
    return this.#deps.registry;
  }

  async list(actor: Actor) {
    assertCan(actor, 'settings.read');
    const rows = await this.#deps.db.select().from(sendingDomains).orderBy(asc(sendingDomains.domain));
    return rows.map(serializeDomain);
  }

  async find(id: string): Promise<DomainRow> {
    const row = await this.#deps.db.query.sendingDomains.findFirst({ where: eq(sendingDomains.id, id) });
    if (!row) throw problems.notFound('Domínio não encontrado.');
    return row;
  }

  async get(actor: Actor, id: string) {
    assertCan(actor, 'settings.read');
    return serializeDomain(await this.find(id));
  }

  /** Domínio verificado da conta pelo nome (para validar o "De"); nulo se não for verificado. */
  async verifiedByName(domain: string): Promise<DomainRow | null> {
    const row = await this.#deps.db.query.sendingDomains.findFirst({
      where: and(eq(sendingDomains.domain, domain.toLowerCase()), eq(sendingDomains.status, 'verified')),
    });
    return row ?? null;
  }

  async create(actor: Actor, input: z.infer<typeof domainInputSchema>) {
    const { domain } = input;
    await requirePermission(this.#deps.db, actor, 'settings.write', {
      action: 'sending_domains.create',
      details: { domain },
      workspaceId: null,
    });
    if (isFreeEmailDomain(domain)) {
      throw problems.unprocessable(
        `${domain} é um email gratuito: esses provedores não permitem que outros serviços enviem em nome deles. Use um domínio próprio (por exemplo, o do seu site).`,
      );
    }
    const existing = await this.#deps.db.query.sendingDomains.findFirst({ where: eq(sendingDomains.domain, domain) });
    if (existing) throw problems.conflict('Este domínio já está cadastrado na sua conta.');
    const settings = await this.#deps.usage.settings();
    const limit = settings?.limits.sending_domains ?? null;
    if (limit !== null) {
      const [row] = await this.#deps.db.select({ n: count() }).from(sendingDomains);
      if ((row?.n ?? 0) >= limit) {
        throw problems.planLimit(
          'sending_domains',
          `Seu plano permite ${String(limit)} domínio(s) de envio. Remova um ou troque de plano.`,
          limit,
        );
      }
    }
    const identity = await this.#registry().createSendingDomain(domain);
    const now = this.#deps.clock.now();
    const dns = await inspectDomain(this.#deps.resolver, domain, now);
    const [row] = await this.#deps.db
      .insert(sendingDomains)
      .values({
        id: uuidv7(),
        domain,
        mailFromDomain: identity.mail_from_domain,
        region: identity.region,
        records: identity.records,
        dns,
        createdByUserId: actor.kind === 'user' ? actor.userId : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw problems.conflict('Este domínio já está cadastrado na sua conta.');
    await recordAudit(this.#deps.db, actor, {
      action: 'sending_domains.create',
      targetType: 'sending_domain',
      targetId: row.id,
      details: { domain },
      workspaceId: null,
    });
    return serializeDomain(row);
  }

  /** Confere no SES (pelo master) e relê o DNS. Avisa por email na primeira vez que fica verde. */
  async check(id: string) {
    const row = await this.find(id);
    const status = await this.#registry().sendingDomainStatus(row.domain);
    const now = this.#deps.clock.now();
    const dns = await inspectDomain(this.#deps.resolver, row.domain, now);
    const verified = status.verified_for_sending;
    const failed = status.dkim_status === 'failed';
    const [updated] = await this.#deps.db
      .update(sendingDomains)
      .set({
        status: verified ? 'verified' : failed ? 'failed' : 'pending',
        dkimStatus: status.dkim_status,
        mailFromStatus: status.mail_from_status,
        verifiedAt: verified ? (row.verifiedAt ?? now) : null,
        lastCheckedAt: now,
        dns,
        updatedAt: now,
      })
      .where(eq(sendingDomains.id, id))
      .returning();
    if (!updated) throw problems.notFound('Domínio não encontrado.');
    if (verified && !row.verifiedAt) await this.#notifyVerified(updated);
    return serializeDomain(updated);
  }

  async checkNow(actor: Actor, id: string) {
    assertCan(actor, 'settings.read');
    return this.check(id);
  }

  async #notifyVerified(row: DomainRow): Promise<void> {
    const recipients = new Set<string>();
    const owner = await this.#deps.db.query.users.findFirst({
      where: and(eq(users.role, 'owner'), isNull(users.disabledAt)),
    });
    if (owner) recipients.add(owner.email);
    if (row.createdByUserId) {
      const creator = await this.#deps.db.query.users.findFirst({ where: eq(users.id, row.createdByUserId) });
      if (creator && !creator.disabledAt) recipients.add(creator.email);
    }
    for (const to of recipients) {
      await this.#deps.mailer
        .send(systemEmails.domainVerified(to, { domain: row.domain, url: `${this.#deps.publicUrl}/senders` }))
        .catch(() => undefined);
    }
  }

  /** Job periódico: confere os domínios que ainda não estão verdes (e revalida os verdes 1x/dia). */
  async checkPending(): Promise<{ checked: number; verified: number }> {
    const rows = await this.#deps.db.select().from(sendingDomains).where(ne(sendingDomains.status, 'verified'));
    let verified = 0;
    for (const row of rows) {
      try {
        const result = await this.check(row.id);
        if (result.status === 'verified') verified += 1;
      } catch (error) {
        // Um domínio com problema não impede a checagem dos outros.
        if (!(error instanceof HttpProblem)) throw error;
      }
    }
    return { checked: rows.length, verified };
  }

  async sendInstructions(actor: Actor, id: string, input: z.infer<typeof dnsInstructionsSchema>) {
    await requirePermission(this.#deps.db, actor, 'settings.write', {
      action: 'sending_domains.send_instructions',
      targetType: 'sending_domain',
      targetId: id,
      workspaceId: null,
    });
    const row = serializeDomain(await this.find(id));
    const requester = actor.kind === 'user' ? `${actor.name} <${actor.email}>` : 'A equipe';
    await this.#deps.mailer.send(
      systemEmails.dnsInstructions(input.email, { domain: row.domain, requester, records: row.records }),
    );
    await recordAudit(this.#deps.db, actor, {
      action: 'sending_domains.send_instructions',
      targetType: 'sending_domain',
      targetId: id,
      details: { email: input.email },
      workspaceId: null,
    });
  }

  /**
   * "Configurar automaticamente" com um token da Cloudflare: cria os registros que faltam e devolve o
   * resultado de cada um. O token só vive nesta chamada (não é gravado nem vai para o log).
   */
  async configureCloudflare(actor: Actor, id: string, input: z.infer<typeof cloudflareSetupSchema>) {
    await requirePermission(this.#deps.db, actor, 'settings.write', {
      action: 'sending_domains.cloudflare_setup',
      targetType: 'sending_domain',
      targetId: id,
      workspaceId: null,
    });
    const domain = serializeDomain(await this.find(id));
    const client = new CloudflareDns(input.api_token, this.#deps.cloudflareFetch ?? fetch);
    let results: CloudflareRecordResult[];
    try {
      results = await client.apply(domain.domain, domain.records);
    } catch (error) {
      if (error instanceof CloudflareError) {
        throw error.kind === 'api' ? problems.serviceUnavailable(error.message) : problems.unprocessable(error.message);
      }
      throw error;
    }
    await recordAudit(this.#deps.db, actor, {
      action: 'sending_domains.cloudflare_setup',
      targetType: 'sending_domain',
      targetId: id,
      details: { results: results.map((r) => `${r.type} ${r.name}: ${r.outcome}`) },
      workspaceId: null,
    });
    return { results, domain };
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await requirePermission(this.#deps.db, actor, 'settings.write', {
      action: 'sending_domains.delete',
      targetType: 'sending_domain',
      targetId: id,
      workspaceId: null,
    });
    const row = await this.find(id);
    const domainSenders = await this.#deps.db.select({ id: senders.id }).from(senders).where(eq(senders.domainId, id));
    if (domainSenders.length > 0) {
      const [inUse] = await this.#deps.db
        .select({ n: count() })
        .from(transactionalNotifications)
        .where(
          inArray(
            transactionalNotifications.senderId,
            domainSenders.map((sender) => sender.id),
          ),
        );
      if ((inUse?.n ?? 0) > 0) {
        throw problems.conflict(
          'Há notificações transacionais usando remetentes deste domínio. Troque o remetente delas antes.',
        );
      }
    }
    await this.#registry().removeSendingDomain(row.domain);
    await this.#deps.db.delete(sendingDomains).where(eq(sendingDomains.id, id));
    await recordAudit(this.#deps.db, actor, {
      action: 'sending_domains.delete',
      targetType: 'sending_domain',
      targetId: id,
      details: { domain: row.domain },
      workspaceId: null,
    });
  }
}
