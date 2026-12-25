/**
 * Limites do plano (vindos do master por `PUT /internal/limits`) e uso do silo:
 * - limite rígido: workspaces e membros sempre; contatos só com o excedente desligado;
 * - limite suave: aviso por email ao owner em 80% e 100% (uma vez por recurso e período);
 * - uso diário: fotografia por dia, enviada ao master e servida em `GET /internal/usage`.
 */
import { toCalendarDate, type Clock } from '@argos/shared/dates';
import type { DailyUsage, LimitsBody } from '@argos/shared/internal-api';
import { problems } from '@argos/server-kit';
import { and, asc, count, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import type { Database, DbExecutor } from '../db/client.ts';
import { contacts, limitNotices, usageDaily, users, workspaces } from '../db/schema.ts';
import { systemEmails, type SystemMailer } from '../mail/system-mail.ts';

export type LimitedResource = 'contacts' | 'workspaces' | 'members' | 'emails_per_month';

const RESOURCE_LABEL: Record<LimitedResource, string> = {
  contacts: 'contatos',
  workspaces: 'workspaces',
  members: 'membros',
  emails_per_month: 'emails no mês',
};

export interface UsageDeps {
  db: Database;
  clock: Clock;
  mailer: SystemMailer;
  publicUrl: string;
}

export class UsageService {
  readonly #deps: UsageDeps;

  constructor(deps: UsageDeps) {
    this.#deps = deps;
  }

  async settings(): Promise<LimitsBody | null> {
    const row = await this.#deps.db.query.siloSettings.findFirst({ columns: { settings: true } });
    return row?.settings ?? null;
  }

  async current(executor: DbExecutor = this.#deps.db) {
    const [contactRow] = await executor.select({ n: count() }).from(contacts);
    const [workspaceRow] = await executor.select({ n: count() }).from(workspaces);
    const [memberRow] = await executor.select({ n: count() }).from(users).where(isNull(users.disabledAt));
    const today = await this.#deps.db.query.usageDaily.findFirst({
      where: eq(usageDaily.date, toCalendarDate(this.#deps.clock.now())),
    });
    return {
      contacts: contactRow?.n ?? 0,
      workspaces: workspaceRow?.n ?? 0,
      members: memberRow?.n ?? 0,
      emails_this_month: await this.#emailsThisMonth(),
      emails_today: today?.emailsSent ?? 0,
    };
  }

  async #emailsThisMonth(): Promise<number> {
    const today = toCalendarDate(this.#deps.clock.now());
    const rows = await this.#deps.db
      .select({ sent: usageDaily.emailsSent })
      .from(usageDaily)
      .where(and(gte(usageDaily.date, `${today.slice(0, 7)}-01`), lte(usageDaily.date, today)));
    return rows.reduce((sum, row) => sum + row.sent, 0);
  }

  /**
   * Barra a ação que passaria do limite rígido. Contatos com excedente ligado passam (o excedente é
   * cobrado pelo master no fechamento do mês). Sem plano recebido ainda (antes do bootstrap), não barra.
   */
  async ensureCapacity(resource: Exclude<LimitedResource, 'emails_per_month'>, adding: number, executor?: DbExecutor) {
    const settings = await this.settings();
    if (!settings) return;
    const limit = settings.limits[resource];
    if (limit === null) return;
    if (resource === 'contacts' && settings.overage_enabled) return;
    const usage = await this.current(executor);
    if (usage[resource] + adding > limit) {
      throw problems.planLimit(
        resource,
        `O plano permite até ${limit.toLocaleString('pt-BR')} ${RESOURCE_LABEL[resource]}; a conta já tem ${usage[resource].toLocaleString('pt-BR')}. Troque de plano para crescer.`,
        limit,
      );
    }
  }

  /** Avisa o owner em 80% e 100% dos limites (uma vez por período). Chamado depois de mudanças e no job diário. */
  async checkSoftLimits(): Promise<number> {
    const { db, clock, mailer } = this.#deps;
    const settings = await this.settings();
    if (!settings) return 0;
    const usage = await this.current();
    const month = toCalendarDate(clock.now()).slice(0, 7);
    const checks: { resource: LimitedResource; used: number; limit: number | null; period: string }[] = [
      { resource: 'contacts', used: usage.contacts, limit: settings.limits.contacts, period: 'total' },
      {
        resource: 'emails_per_month',
        used: usage.emails_this_month,
        limit: settings.limits.emails_per_month,
        period: month,
      },
    ];
    const owner = await db.query.users.findFirst({ where: and(eq(users.role, 'owner'), isNull(users.disabledAt)) });
    let sent = 0;
    for (const check of checks) {
      if (check.limit === null || check.limit <= 0) continue;
      const percent = Math.floor((check.used / check.limit) * 100);
      for (const level of [100, 80]) {
        if (percent < level) continue;
        const inserted = await db
          .insert(limitNotices)
          .values({ resource: check.resource, level, period: check.period })
          .onConflictDoNothing()
          .returning({ level: limitNotices.level });
        if (inserted.length > 0 && owner) {
          await mailer.send(
            systemEmails.limitWarning(owner.email, {
              resource: RESOURCE_LABEL[check.resource],
              percent: level,
              used: check.used,
              limit: check.limit,
              url: `${this.#deps.publicUrl}/plano`,
            }),
          );
          sent++;
        }
        break; // só o nível mais alto atingido
      }
      // Contatos que voltaram para baixo de 80%: libera os avisos para a próxima subida.
      if (check.period === 'total' && percent < 80) {
        await db.delete(limitNotices).where(eq(limitNotices.resource, check.resource));
      }
    }
    return sent;
  }

  /** Soma envios aceitos pelo provedor, bounces e reclamações no dia (somente incremento). */
  async recordSending(counts: { sent?: number; bounces?: number; complaints?: number }): Promise<void> {
    const date = toCalendarDate(this.#deps.clock.now());
    const sent = counts.sent ?? 0;
    const bounces = counts.bounces ?? 0;
    const complaints = counts.complaints ?? 0;
    await this.#deps.db
      .insert(usageDaily)
      .values({ date, emailsSent: sent, bounces, complaints })
      .onConflictDoUpdate({
        target: usageDaily.date,
        set: {
          emailsSent: sql`${usageDaily.emailsSent} + ${sent}`,
          bounces: sql`${usageDaily.bounces} + ${bounces}`,
          complaints: sql`${usageDaily.complaints} + ${complaints}`,
          updatedAt: this.#deps.clock.now(),
        },
      });
  }

  /** Uso de IA no dia: pedidos ao assistente e chamadas de ferramenta pelo MCP (somente incremento). */
  async recordAi(counts: { assistant?: number; mcp?: number }): Promise<void> {
    const date = toCalendarDate(this.#deps.clock.now());
    const assistant = counts.assistant ?? 0;
    const mcp = counts.mcp ?? 0;
    await this.#deps.db
      .insert(usageDaily)
      .values({ date, aiAssistantRequests: assistant, mcpToolCalls: mcp })
      .onConflictDoUpdate({
        target: usageDaily.date,
        set: {
          aiAssistantRequests: sql`${usageDaily.aiAssistantRequests} + ${assistant}`,
          mcpToolCalls: sql`${usageDaily.mcpToolCalls} + ${mcp}`,
          updatedAt: this.#deps.clock.now(),
        },
      });
  }

  /** Emails do mês: com excedente desligado, o limite do plano é rígido. */
  async ensureEmailQuota(adding: number): Promise<void> {
    const settings = await this.settings();
    if (!settings || settings.overage_enabled) return;
    const limit = settings.limits.emails_per_month;
    if (limit === null) return;
    const used = await this.#emailsThisMonth();
    if (used + adding > limit) {
      throw problems.planLimit(
        'emails_per_month',
        `Sua conta já enviou ${used.toLocaleString('pt-BR')} de ${limit.toLocaleString('pt-BR')} emails do plano neste mês.`,
        limit,
      );
    }
  }

  /** Grava a fotografia do dia (contadores absolutos; envios somam pelo `recordSent`). */
  async snapshot(date = toCalendarDate(this.#deps.clock.now())): Promise<DailyUsage> {
    const usage = await this.current();
    const [row] = await this.#deps.db
      .insert(usageDaily)
      .values({ date, contactsTotal: usage.contacts, workspaces: usage.workspaces, members: usage.members })
      .onConflictDoUpdate({
        target: usageDaily.date,
        set: {
          contactsTotal: usage.contacts,
          workspaces: usage.workspaces,
          members: usage.members,
          updatedAt: this.#deps.clock.now(),
        },
      })
      .returning();
    if (!row) throw new Error('falha ao gravar o uso do dia');
    return toDailyUsage(row);
  }

  async range(from: string, to: string): Promise<DailyUsage[]> {
    const rows = await this.#deps.db
      .select()
      .from(usageDaily)
      .where(and(gte(usageDaily.date, from), lte(usageDaily.date, to)))
      .orderBy(asc(usageDaily.date));
    return rows.map(toDailyUsage);
  }

  async markReported(date: string): Promise<void> {
    await this.#deps.db.update(usageDaily).set({ reportedAt: this.#deps.clock.now() }).where(eq(usageDaily.date, date));
  }

  /** Página "Plano e uso" do console. */
  async overview() {
    const settings = await this.settings();
    const usage = await this.current();
    const row = await this.#deps.db.query.siloSettings.findFirst({ columns: { slug: true, displayName: true } });
    return {
      account: row ? { slug: row.slug, display_name: row.displayName } : null,
      plan: settings?.plan ?? null,
      limits: settings?.limits ?? null,
      features: settings?.features ?? null,
      overage_enabled: settings?.overage_enabled ?? false,
      usage,
    };
  }
}

function toDailyUsage(row: typeof usageDaily.$inferSelect): DailyUsage {
  return {
    date: row.date,
    emails_sent: row.emailsSent,
    contacts_total: row.contactsTotal,
    bounces: row.bounces,
    complaints: row.complaints,
    workspaces: row.workspaces,
    members: row.members,
    ai_assistant_requests: row.aiAssistantRequests,
    mcp_tool_calls: row.mcpToolCalls,
  };
}
