/**
 * Leitura do DNS atual do domínio (seção 5.6, passo 1): NS, MX, SPF e DMARC, e quem gerencia o DNS a
 * partir dos servidores NS. Nada aqui altera o DNS do cliente.
 */
import { promises as dnsPromises } from 'node:dns';
import type { DnsSnapshot } from '../db/schema.ts';

export interface DnsResolver {
  resolveNs(name: string): Promise<string[]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
}

export const systemResolver: DnsResolver = {
  resolveNs: (name) => dnsPromises.resolveNs(name),
  resolveMx: (name) => dnsPromises.resolveMx(name),
  resolveTxt: (name) => dnsPromises.resolveTxt(name),
  resolveCname: (name) => dnsPromises.resolveCname(name),
};

/** Provedores com instruções próprias no assistente; a chave é o identificador das instruções. */
export const DNS_PROVIDERS = [
  { id: 'cloudflare', name: 'Cloudflare', pattern: /\.ns\.cloudflare\.com$/ },
  { id: 'registrobr', name: 'Registro.br', pattern: /\.dns\.br$/ },
  { id: 'godaddy', name: 'GoDaddy', pattern: /\.domaincontrol\.com$/ },
  { id: 'hostinger', name: 'Hostinger', pattern: /(\.dns-parking\.com|\.hostinger\.\w+)$/ },
  { id: 'hostgator', name: 'HostGator', pattern: /\.hostgator\.com(\.br)?$/ },
  { id: 'locaweb', name: 'Locaweb', pattern: /\.locaweb\.com\.br$/ },
  { id: 'kinghost', name: 'KingHost', pattern: /\.kinghost\.net$/ },
  { id: 'route53', name: 'Amazon Route 53', pattern: /\.awsdns-\d+\.(com|net|org|co\.uk)$/ },
  { id: 'google', name: 'Google Cloud DNS', pattern: /\.googledomains\.com$|ns-cloud-\w+\.googledomains\.com$/ },
] as const;
export type DnsProviderId = (typeof DNS_PROVIDERS)[number]['id'];

/** Domínios de email gratuito: não permitem envio por terceiros (seção 5.6). */
export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'hotmail.com',
  'hotmail.com.br',
  'outlook.com',
  'outlook.com.br',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.com.br',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'uol.com.br',
  'bol.com.br',
  'terra.com.br',
  'ig.com.br',
  'r7.com',
  'globo.com',
  'globomail.com',
  'zipmail.com.br',
  'protonmail.com',
  'proton.me',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'yandex.com',
  'zoho.com',
]);

export function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_DOMAINS.has(domain.trim().toLowerCase());
}

export function detectProvider(nameservers: readonly string[]): { id: DnsProviderId; name: string } | null {
  for (const ns of nameservers) {
    const host = ns.toLowerCase().replace(/\.$/, '');
    const match = DNS_PROVIDERS.find((provider) => provider.pattern.test(host));
    if (match) return { id: match.id, name: match.name };
  }
  return null;
}

/** Domínio registrável aproximado, para mostrar "com o provedor X" quando o NS é desconhecido. */
export function nameserverOwner(nameservers: readonly string[]): string | null {
  const first = nameservers[0]?.toLowerCase().replace(/\.$/, '');
  if (!first) return null;
  const parts = first.split('.');
  const tail = parts.slice(-3);
  // .com.br, .net.br etc. têm 3 rótulos no domínio registrável.
  return tail.length === 3 && tail[2] === 'br' && (tail[1]?.length ?? 0) <= 3
    ? tail.join('.')
    : parts.slice(-2).join('.');
}

async function safe<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

export async function inspectDomain(resolver: DnsResolver, domain: string, now: Date): Promise<DnsSnapshot> {
  const [nameservers, mx, txt, dmarc] = await Promise.all([
    safe(resolver.resolveNs(domain), []),
    safe(resolver.resolveMx(domain), []),
    safe(resolver.resolveTxt(domain), []),
    safe(resolver.resolveTxt(`_dmarc.${domain}`), []),
  ]);
  const joined = (records: string[][]) => records.map((chunks) => chunks.join(''));
  const provider = detectProvider(nameservers);
  return {
    nameservers: nameservers.map((ns) => ns.toLowerCase()).sort(),
    provider: provider?.name ?? null,
    mx: mx.sort((a, b) => a.priority - b.priority).map((record) => record.exchange.toLowerCase()),
    spf: joined(txt).find((value) => value.toLowerCase().startsWith('v=spf1')) ?? null,
    dmarc: joined(dmarc).find((value) => value.toLowerCase().startsWith('v=dmarc1')) ?? null,
    checkedAt: now.toISOString(),
  };
}

/** Resolve um nome que deveria ter o valor esperado (para dizer ao cliente qual registro falta). */
export async function recordPresent(
  resolver: DnsResolver,
  record: { type: 'CNAME' | 'MX' | 'TXT'; name: string; value: string },
): Promise<boolean> {
  const expected = record.value.toLowerCase().replace(/\.$/, '');
  switch (record.type) {
    case 'CNAME':
      return (await safe(resolver.resolveCname(record.name), [])).some(
        (value) => value.toLowerCase().replace(/\.$/, '') === expected,
      );
    case 'MX':
      return (await safe(resolver.resolveMx(record.name), [])).some(
        (value) => value.exchange.toLowerCase().replace(/\.$/, '') === expected,
      );
    case 'TXT':
      return (await safe(resolver.resolveTxt(record.name), [])).some(
        (chunks) => chunks.join('').toLowerCase() === expected,
      );
  }
}
