/**
 * Marca própria (white-label) e domínio próprio do console, recursos do plano (seção 5.1 e 3.x):
 *
 * - **marca:** nome, logo e cores no console e nas páginas públicas. Sem o recurso `white_label`, vale
 *   a marca Argos Mail (o que foi salvo fica guardado e volta se o plano voltar a incluir);
 * - **domínio do console:** o cliente aponta um CNAME (`mail.cliente.com.br` → subdomínio do silo); o
 *   engine confere o DNS e pede ao master para ligar o host no orquestrador (certificado incluso).
 *   A verificação roda junto com a dos domínios de envio (a cada 5 minutos).
 *
 * Só o owner muda (ação administrativa do silo).
 */
import { domainNameSchema } from '@argos/shared/internal-api';
import { InternalApiError } from '@argos/shared/internal-api';
import type { Clock } from '@argos/shared/dates';
import { problems } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { assertCan, recordAudit, requireOwner } from '../access/audit.ts';
import type { Actor } from '../access/permissions.ts';
import type { Database } from '../db/client.ts';
import { siloSettings, type SiloBrand } from '../db/schema.ts';
import type { DnsResolver } from '../sending/dns.ts';

const color = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#[0-9a-f]{6}$/, 'Use uma cor no formato #rrggbb.');

export const brandInputSchema = z.object({
  name: z.string().trim().min(1).max(80).nullable().optional(),
  /** Só https (a imagem aparece no console e nas páginas públicas). */
  logo_url: z
    .url({ protocol: /^https$/ })
    .max(2000)
    .nullable()
    .optional(),
  primary_color: color.nullable().optional(),
  accent_color: color.nullable().optional(),
});

export const consoleDomainInputSchema = z.object({ domain: domainNameSchema });

/** Marca Argos Mail (padrão). */
export const DEFAULT_BRAND = { name: 'Argos Mail', logo_url: null, primary_color: '#4f46e5', accent_color: '#0ea5e9' };

export interface EffectiveBrand {
  name: string;
  logo_url: string | null;
  primary_color: string;
  accent_color: string;
  /** Marca própria ativa (o plano inclui e há algo salvo). */
  custom: boolean;
}

export interface ConsoleDomainRegistry {
  setConsoleDomain(domain: string | null): Promise<void>;
}

export interface BrandingDeps {
  db: Database;
  clock: Clock;
  resolver: DnsResolver;
  /** O master (produção); nulo em dev isolado, onde o domínio liga direto. */
  registry: ConsoleDomainRegistry | null;
  publicUrl: string;
}

export class BrandingService {
  readonly #deps: BrandingDeps;

  constructor(deps: BrandingDeps) {
    this.#deps = deps;
  }

  async #settings() {
    return (await this.#deps.db.query.siloSettings.findFirst()) ?? null;
  }

  #publicHost(): string {
    return new URL(this.#deps.publicUrl).hostname.toLowerCase();
  }

  // --- Marca ----------------------------------------------------------------------------------

  /** Marca em vigor (público: a tela de login e as páginas públicas usam). */
  async brand(): Promise<EffectiveBrand> {
    const row = await this.#settings();
    const allowed = row?.settings.features.white_label ?? false;
    const saved: SiloBrand | null = allowed ? (row?.brand ?? null) : null;
    return {
      name: saved?.name ?? (allowed ? (row?.displayName ?? DEFAULT_BRAND.name) : DEFAULT_BRAND.name),
      logo_url: saved?.logo_url ?? null,
      primary_color: saved?.primary_color ?? DEFAULT_BRAND.primary_color,
      accent_color: saved?.accent_color ?? DEFAULT_BRAND.accent_color,
      custom: saved !== null,
    };
  }

  /** Moldura das páginas públicas: nome da conta e, com marca própria, logo e cor. */
  async publicFrame(): Promise<{ account: string; brand: { logoUrl: string | null; color: string | null } }> {
    const row = await this.#settings();
    const brand = await this.brand();
    if (!brand.custom)
      return { account: row?.displayName ?? DEFAULT_BRAND.name, brand: { logoUrl: null, color: null } };
    return { account: brand.name, brand: { logoUrl: brand.logo_url, color: brand.primary_color } };
  }

  /** Configuração salva + se o plano permite (tela de configurações). */
  async brandSettings(actor: Actor) {
    assertCan(actor, 'settings.read');
    const row = await this.#settings();
    return {
      available: row?.settings.features.white_label ?? false,
      saved: row?.brand ?? null,
      effective: await this.brand(),
    };
  }

  async updateBrand(actor: Actor, input: z.infer<typeof brandInputSchema>) {
    await requireOwner(this.#deps.db, actor, { action: 'silo.brand', workspaceId: null });
    const row = await this.#settings();
    if (!row) throw problems.conflict('O silo ainda não foi inicializado.');
    if (!row.settings.features.white_label) {
      throw problems.forbidden('white_label', 'O plano atual não inclui marca própria.');
    }
    const current: SiloBrand = row.brand ?? { name: null, logo_url: null, primary_color: null, accent_color: null };
    const next: SiloBrand = {
      name: input.name === undefined ? current.name : input.name,
      logo_url: input.logo_url === undefined ? current.logo_url : input.logo_url,
      primary_color: input.primary_color === undefined ? current.primary_color : input.primary_color,
      accent_color: input.accent_color === undefined ? current.accent_color : input.accent_color,
    };
    const empty = Object.values(next).every((v) => v === null);
    await this.#deps.db
      .update(siloSettings)
      .set({ brand: empty ? null : next, updatedAt: this.#deps.clock.now() })
      .where(eq(siloSettings.id, 1));
    await recordAudit(this.#deps.db, actor, {
      action: 'silo.brand',
      workspaceId: null,
      details: { fields: Object.keys(input) },
    });
    return this.brandSettings(actor);
  }

  // --- Domínio do console ----------------------------------------------------------------------

  async consoleDomain(actor: Actor) {
    assertCan(actor, 'settings.read');
    const row = await this.#settings();
    return {
      available: row?.settings.features.custom_console_domain ?? false,
      domain: row?.consoleDomain ?? null,
      status: row?.consoleDomainStatus ?? null,
      error: row?.consoleDomainError ?? null,
      checked_at: row?.consoleDomainCheckedAt?.toISOString() ?? null,
      /** O CNAME que o cliente cria: `<domínio> CNAME <isto>`. */
      cname_target: this.#publicHost(),
    };
  }

  async setConsoleDomain(actor: Actor, input: z.infer<typeof consoleDomainInputSchema>) {
    await requireOwner(this.#deps.db, actor, { action: 'silo.console_domain', workspaceId: null });
    const row = await this.#settings();
    if (!row) throw problems.conflict('O silo ainda não foi inicializado.');
    if (!row.settings.features.custom_console_domain) {
      throw problems.forbidden('custom_console_domain', 'O plano atual não inclui domínio próprio no console.');
    }
    const host = this.#publicHost();
    const platform = host.split('.').slice(1).join('.');
    if (input.domain === host || (platform.length > 0 && input.domain.endsWith(`.${platform}`))) {
      throw problems.unprocessable('Use um domínio seu (por exemplo, mail.suaempresa.com.br).');
    }
    if (row.consoleDomain && row.consoleDomain !== input.domain && row.consoleDomainStatus === 'active') {
      await this.#detach();
    }
    await this.#deps.db
      .update(siloSettings)
      .set({
        consoleDomain: input.domain,
        consoleDomainStatus: 'pending',
        consoleDomainError: null,
        consoleDomainCheckedAt: null,
        updatedAt: this.#deps.clock.now(),
      })
      .where(eq(siloSettings.id, 1));
    await recordAudit(this.#deps.db, actor, {
      action: 'silo.console_domain',
      workspaceId: null,
      details: { domain: input.domain },
    });
    await this.checkConsoleDomain();
    return this.consoleDomain(actor);
  }

  async removeConsoleDomain(actor: Actor): Promise<void> {
    await requireOwner(this.#deps.db, actor, { action: 'silo.console_domain_remove', workspaceId: null });
    const row = await this.#settings();
    if (row?.consoleDomainStatus === 'active') await this.#detach();
    await this.#deps.db
      .update(siloSettings)
      .set({
        consoleDomain: null,
        consoleDomainStatus: null,
        consoleDomainError: null,
        consoleDomainCheckedAt: null,
        updatedAt: this.#deps.clock.now(),
      })
      .where(eq(siloSettings.id, 1));
    await recordAudit(this.#deps.db, actor, { action: 'silo.console_domain_remove', workspaceId: null });
  }

  async #detach(): Promise<void> {
    try {
      await this.#deps.registry?.setConsoleDomain(null);
    } catch {
      throw problems.serviceUnavailable('Não foi possível desligar o domínio atual agora. Tente de novo em instantes.');
    }
  }

  /** Job: confere o CNAME do domínio pendente e, se estiver certo, liga pelo master. */
  async checkConsoleDomain(): Promise<'none' | 'pending' | 'active' | 'failed'> {
    const row = await this.#settings();
    if (!row?.consoleDomain || row.consoleDomainStatus === 'active') return row?.consoleDomain ? 'active' : 'none';
    const now = this.#deps.clock.now();
    const save = async (status: 'pending' | 'active' | 'failed', error: string | null) => {
      await this.#deps.db
        .update(siloSettings)
        .set({ consoleDomainStatus: status, consoleDomainError: error, consoleDomainCheckedAt: now })
        .where(eq(siloSettings.id, 1));
      return status;
    };
    const target = this.#publicHost();
    let names: string[];
    try {
      names = await this.#deps.resolver.resolveCname(row.consoleDomain);
    } catch {
      names = [];
    }
    if (!names.some((name) => name.toLowerCase().replace(/\.$/, '') === target)) {
      return save('pending', `O CNAME de ${row.consoleDomain} para ${target} ainda não foi encontrado.`);
    }
    try {
      await this.#deps.registry?.setConsoleDomain(row.consoleDomain);
    } catch (error) {
      const message =
        error instanceof InternalApiError && error.status === 409
          ? 'Este domínio já está em uso por outra conta.'
          : 'Não foi possível ligar o domínio agora; tentaremos de novo em alguns minutos.';
      return save(error instanceof InternalApiError && error.status === 409 ? 'failed' : 'pending', message);
    }
    return save('active', null);
  }
}
