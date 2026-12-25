/**
 * DNS da plataforma: aponta `<slug>.<domínio dos silos>` para o IP do servidor que hospeda o silo, para
 * que clientes em servidores diferentes funcionem sem cadastro manual. Implementação pela API v4 da
 * Cloudflare (fontes em docs/integracoes/cloudflare.md): registro A sem proxy, nunca toca outro tipo.
 */
import { z } from 'zod';

export type DnsPointOutcome = 'created' | 'updated' | 'unchanged';

export interface PlatformDns {
  /** Cria ou corrige o registro A do host (idempotente). */
  pointA(host: string, ipv4: string): Promise<DnsPointOutcome>;
}

export class PlatformDnsError extends Error {
  override readonly name = 'PlatformDnsError';
}

const BASE_URL = 'https://api.cloudflare.com/client/v4';

const envelope = z.object({
  success: z.boolean().optional(),
  errors: z.array(z.object({ code: z.number().optional(), message: z.string() })).optional(),
  result: z.unknown(),
});
const recordSchema = z.object({ id: z.string(), type: z.string(), name: z.string(), content: z.string() });

export class CloudflarePlatformDns implements PlatformDns {
  readonly #token: string;
  readonly #zoneId: string;
  readonly #fetch: typeof fetch;

  constructor(options: { token: string; zoneId: string; fetch?: typeof fetch }) {
    this.#token = options.token;
    this.#zoneId = options.zoneId;
    this.#fetch = options.fetch ?? fetch;
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.#fetch(`${BASE_URL}/zones/${encodeURIComponent(this.#zoneId)}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!response.ok || !parsed.success || parsed.data.success === false) {
      const message = parsed.success ? (parsed.data.errors?.map((e) => e.message).join('; ') ?? '') : '';
      throw new PlatformDnsError(`Cloudflare respondeu ${String(response.status)}${message ? `: ${message}` : ''}`);
    }
    return parsed.data.result;
  }

  async pointA(host: string, ipv4: string): Promise<DnsPointOutcome> {
    const name = host.toLowerCase();
    const found = z.array(recordSchema).parse(await this.#call('GET', `/dns_records?name=${encodeURIComponent(name)}`));
    const other = found.find((r) => r.type !== 'A');
    if (other) throw new PlatformDnsError(`${name} já tem um registro ${other.type}; ajuste o DNS à mão.`);
    const current = found.find((r) => r.type === 'A');
    if (current?.content === ipv4) return 'unchanged';
    const record = { type: 'A', name, content: ipv4, ttl: 1, proxied: false, comment: 'Argos Mail (silo)' };
    if (current) {
      await this.#call('PATCH', `/dns_records/${encodeURIComponent(current.id)}`, record);
      return 'updated';
    }
    await this.#call('POST', '/dns_records', record);
    return 'created';
  }
}
