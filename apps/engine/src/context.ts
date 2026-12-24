/**
 * Monta os services do engine a partir das dependências de infraestrutura. Rotas HTTP, MCP e o
 * assistente de IA (fases seguintes) recebem estes mesmos objetos: a regra de negócio, a checagem de
 * permissão e o audit log ficam só nos services.
 */
import type { CaptchaVerifier } from '@argos/server-kit';
import { TurnstileVerifier } from '@argos/server-kit';
import type { Clock } from '@argos/shared/dates';
import type { AnnouncementsBody } from '@argos/shared/internal-api';
import { AuditService } from './access/audit.ts';
import { AnnouncementsService } from './announcements/service.ts';
import { ApiKeysService } from './api-keys/service.ts';
import { AuthService } from './auth/service.ts';
import { FieldsService } from './contacts/fields.ts';
import { ImportsService } from './contacts/imports.ts';
import { ContactsService } from './contacts/service.ts';
import { Suppressions } from './contacts/suppression.ts';
import type { Database } from './db/client.ts';
import { QUEUES, type JobQueue } from './jobs/queue.ts';
import { PublicSubscriptionService } from './lists/public.ts';
import { ListsService } from './lists/service.ts';
import type { SystemMailer } from './mail/system-mail.ts';
import { SiloKeys } from './security/keys.ts';
import { SiloService } from './silo/bootstrap.ts';
import type { MasterClient } from './silo/master-client.ts';
import { UsageService } from './usage/service.ts';
import { WorkspacesService } from './workspaces/service.ts';

export interface ServiceDeps {
  db: Database;
  clock: Clock;
  encryptionKey: string;
  mailer: SystemMailer;
  queue: JobQueue;
  publicUrl: string;
  sessionTtlHours: number;
  /** Ligação com o master (uso diário, resumo de cobrança); nula em dev sem master. */
  master?: MasterClient | null;
  /** Verificador do captcha a partir do segredo do workspace (padrão: Turnstile real). */
  captcha?: (secret: string) => CaptchaVerifier;
}

export function createServices(deps: ServiceDeps) {
  const { db, clock, mailer } = deps;
  const publicUrl = deps.publicUrl.replace(/\/+$/, '');
  const keys = new SiloKeys(deps.encryptionKey);
  const suppressions = new Suppressions(keys);
  const usage = new UsageService({ db, clock, mailer, publicUrl });
  const fields = new FieldsService(db);
  const contacts = new ContactsService({ db, clock, usage, fields, suppressions });
  const lists = new ListsService({ db, clock, suppressions, mailer, publicUrl });
  const silo = new SiloService(db, clock, publicUrl);
  const workspaces = new WorkspacesService({ db, clock, keys, mailer, usage, publicUrl });
  return {
    db,
    clock,
    keys,
    queue: deps.queue,
    master: deps.master ?? null,
    publicUrl,
    silo,
    usage,
    suppressions,
    fields,
    contacts,
    lists,
    workspaces,
    auth: new AuthService({ db, clock, keys, mailer, sessionTtlHours: deps.sessionTtlHours }),
    apiKeys: new ApiKeysService(db, clock),
    audit: new AuditService(db),
    announcements: new AnnouncementsService(db, clock),
    imports: new ImportsService({
      db,
      clock,
      usage,
      fields,
      suppressions,
      enqueue: (importId) => deps.queue.send(QUEUES.contactImport, { import_id: importId }),
    }),
    publicLists: new PublicSubscriptionService({
      db,
      clock,
      keys,
      suppressions,
      lists,
      contacts,
      usage,
      publicUrl,
      captcha: deps.captcha ?? ((secret) => new TurnstileVerifier(secret)),
    }),
  };
}

export type Services = ReturnType<typeof createServices>;

/** O que a API interna do engine expõe ao master além do estado da conta (uso, suporte, comunicados). */
export function internalAccountOf(services: Services) {
  return {
    usage: async (from: string, to: string) => {
      await services.usage.snapshot();
      return services.usage.range(from, to);
    },
    supportSession: async (input: {
      operator: { id: string; name: string; email: string };
      reason: string;
      ttlSeconds: number;
    }) => {
      const { token, expiresAt } = await services.auth.createSupportToken(input);
      // O token vai no fragmento (#): não aparece em logs de acesso nem no Referer.
      return { loginUrl: `${services.publicUrl}/suporte#token=${token}`, expiresAt };
    },
    replaceAnnouncements: (body: AnnouncementsBody) => services.announcements.replace(body),
  };
}
