/**
 * Painel "Saúde do envio" (seção 5.6): DNS, reputação (bounce e reclamação), conformidade com as
 * exigências do Gmail e do Yahoo para envio em massa, e recomendações em linguagem simples.
 */
import type { Clock } from '@argos/shared/dates';
import { asc } from 'drizzle-orm';
import { assertCan, workspaceOf } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { sendingDomains } from '../db/schema.ts';
import type { MessagesService } from '../messages/service.ts';

export type HealthLevel = 'green' | 'yellow' | 'red';

/** Limites de referência: Gmail pede reclamação abaixo de 0,3% (ideal abaixo de 0,1%). */
export const COMPLAINT_RED = 0.003;
export const COMPLAINT_YELLOW = 0.001;
export const BOUNCE_RED = 0.05;
export const BOUNCE_YELLOW = 0.02;

interface Check {
  id: string;
  level: HealthLevel;
  message: string;
}

function worst(levels: readonly HealthLevel[]): HealthLevel {
  if (levels.includes('red')) return 'red';
  if (levels.includes('yellow')) return 'yellow';
  return 'green';
}

export class SendingHealthService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #messages: MessagesService;

  constructor(db: Database, clock: Clock, messages: MessagesService) {
    this.#db = db;
    this.#clock = clock;
    this.#messages = messages;
  }

  async overview(actor: Actor) {
    const workspaceId = workspaceOf(actor);
    assertCan(actor, 'analytics.read');
    const since = new Date(this.#clock.now().getTime() - 30 * 86_400_000);
    const totals = await this.#messages.totals(workspaceId, since);
    const domains = await this.#db.select().from(sendingDomains).orderBy(asc(sendingDomains.domain));
    const bounceRate = totals.accepted > 0 ? totals.bounced / totals.accepted : 0;
    const complaintRate = totals.accepted > 0 ? totals.complained / totals.accepted : 0;

    const checks: Check[] = [];
    const verified = domains.filter((d) => d.status === 'verified');
    checks.push(
      domains.length === 0
        ? { id: 'domain', level: 'red', message: 'Nenhum domínio de envio cadastrado. Sem ele, nenhum email sai.' }
        : verified.length === 0
          ? {
              id: 'domain',
              level: 'yellow',
              message: 'O domínio ainda não foi verificado: confira os registros de DNS.',
            }
          : { id: 'domain', level: 'green', message: 'Domínio verificado e pronto para enviar.' },
    );
    if (domains.length > 0) {
      const dkimOk = domains.every((d) => d.dkimStatus === 'success');
      checks.push({
        id: 'dkim',
        level: dkimOk ? 'green' : 'yellow',
        message: dkimOk
          ? 'DKIM assinado com o seu domínio (alinhado com o DMARC).'
          : 'Falta publicar os 3 registros CNAME de DKIM.',
      });
      const spfOk = domains.every((d) => d.mailFromStatus === 'success');
      checks.push({
        id: 'spf',
        level: spfOk ? 'green' : 'yellow',
        message: spfOk
          ? 'SPF alinhado pelo subdomínio de envio (MAIL FROM).'
          : 'Falta publicar o MX e o TXT do subdomínio de envio (MAIL FROM).',
      });
      const dmarcOk = domains.every((d) => Boolean(d.dns?.dmarc));
      checks.push({
        id: 'dmarc',
        level: dmarcOk ? 'green' : 'yellow',
        message: dmarcOk
          ? 'O domínio tem um registro DMARC, exigido pelo Gmail e pelo Yahoo para envio em massa.'
          : 'Publique um registro DMARC (_dmarc). Gmail e Yahoo exigem para quem envia em massa.',
      });
    }
    checks.push({
      id: 'complaints',
      level: complaintRate >= COMPLAINT_RED ? 'red' : complaintRate >= COMPLAINT_YELLOW ? 'yellow' : 'green',
      message:
        complaintRate >= COMPLAINT_YELLOW
          ? 'Muitas pessoas estão marcando seus emails como spam. Envie só para quem pediu e facilite o descadastro.'
          : 'Taxa de reclamação saudável (abaixo de 0,1%).',
    });
    checks.push({
      id: 'bounces',
      level: bounceRate >= BOUNCE_RED ? 'red' : bounceRate >= BOUNCE_YELLOW ? 'yellow' : 'green',
      message:
        bounceRate >= BOUNCE_YELLOW
          ? 'Muitos endereços inexistentes. Limpe a lista e use confirmação dupla (double opt-in) nas inscrições.'
          : 'Taxa de bounce saudável (abaixo de 2%).',
    });

    return {
      level: worst(checks.map((c) => c.level)),
      period_days: 30,
      totals,
      bounce_rate: bounceRate,
      complaint_rate: complaintRate,
      checks,
      domains: domains.map((d) => ({
        id: d.id,
        domain: d.domain,
        status: d.status,
        verified_at: d.verifiedAt?.toISOString() ?? null,
      })),
    };
  }
}
