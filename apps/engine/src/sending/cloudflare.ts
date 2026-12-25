/**
 * "Configurar automaticamente" (seção 5.6, passo 2): cria os registros do domínio de envio na
 * Cloudflare com um token de API informado pelo cliente. Consultado em 2026-12-25 na documentação
 * oficial da API v4 (developers.cloudflare.com/api):
 *
 * - base `https://api.cloudflare.com/client/v4`, `Authorization: Bearer <token>`;
 * - `GET /zones?name=<domínio>` (filtro exato, padrão "equal");
 * - `GET /zones/{zone_id}/dns_records?type=<tipo>&name=<fqdn>` (`name` = `name.exact`);
 * - `POST /zones/{zone_id}/dns_records` com `type`, `name`, `content`, `ttl` (1 = automático),
 *   `proxied` (padrão false), `priority` (MX) e `comment`;
 * - envelope `{ success, errors: [{ code, message }], result }`;
 * - permissões do token: leitura de zona e edição de DNS.
 *
 * Regras: o token **nunca é gravado nem registrado** (uso único, só nesta chamada); um registro que
 * já existe com o mesmo valor não é recriado; um que existe com outro valor **não é sobrescrito**
 * (vira conflito para o cliente resolver); DMARC só entra se o domínio não tiver nenhum.
 */
import type { DnsRecord } from '@argos/shared/internal-api';

const API = 'https://api.cloudflare.com/client/v4';

export type CloudflareOutcome = 'created' | 'exists' | 'conflict' | 'skipped' | 'error';

export interface CloudflareRecordResult {
  type: DnsRecord['type'];
  name: string;
  purpose: DnsRecord['purpose'];
  outcome: CloudflareOutcome;
  detail: string | null;
}

export class CloudflareError extends Error {
  override readonly name = 'CloudflareError';
  /** 'auth' (token inválido ou sem permissão) · 'zone' (domínio não está nesta conta) · 'api'. */
  readonly kind: 'auth' | 'zone' | 'api';

  constructor(kind: 'auth' | 'zone' | 'api', message: string) {
    super(message);
    this.kind = kind;
  }
}

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

interface ExistingRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
}

/** TXT na Cloudflare: o conteúdo pode voltar com ou sem aspas. */
function unquote(value: string): string {
  return value.replace(/^"|"$/g, '').replace(/"\s*"/g, '');
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase().replace(/\.$/, '') === b.toLowerCase().replace(/\.$/, '');
}

export class CloudflareDns {
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  async #call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new CloudflareError('api', 'Não foi possível falar com a Cloudflare agora. Tente de novo.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new CloudflareError(
        'auth',
        'A Cloudflare recusou o token. Confira se ele está ativo e tem permissão de leitura da zona e edição de DNS.',
      );
    }
    let envelope: Envelope<T>;
    try {
      envelope = (await response.json()) as Envelope<T>;
    } catch {
      throw new CloudflareError('api', `A Cloudflare respondeu ${String(response.status)} sem um JSON válido.`);
    }
    if (!response.ok || !envelope.success) {
      const message = envelope.errors?.map((e) => e.message).join('; ') ?? `status ${String(response.status)}`;
      throw new CloudflareError('api', `A Cloudflare recusou o pedido: ${message}`);
    }
    return envelope.result;
  }

  /** Zona do domínio: o próprio domínio ou um domínio pai (subdomínio). */
  async findZone(domain: string): Promise<{ id: string; name: string }> {
    const labels = domain.toLowerCase().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const candidate = labels.slice(i).join('.');
      const zones = await this.#call<{ id: string; name: string; status: string }[]>(
        'GET',
        `/zones?name=${encodeURIComponent(candidate)}`,
      );
      const zone = zones.find((z) => sameName(z.name, candidate));
      if (zone) return { id: zone.id, name: zone.name };
    }
    throw new CloudflareError(
      'zone',
      `O domínio ${domain} não está nesta conta da Cloudflare (ou o token não tem acesso à zona).`,
    );
  }

  async #existing(zoneId: string, type: string, name: string): Promise<ExistingRecord[]> {
    return this.#call<ExistingRecord[]>(
      'GET',
      `/zones/${encodeURIComponent(zoneId)}/dns_records?type=${type}&name=${encodeURIComponent(name)}`,
    );
  }

  /** Cria os registros que faltam; nunca apaga nem muda o que o cliente já tem. */
  async apply(domain: string, records: readonly DnsRecord[]): Promise<CloudflareRecordResult[]> {
    const zone = await this.findZone(domain);
    const results: CloudflareRecordResult[] = [];
    for (const record of records) {
      const base = { type: record.type, name: record.name, purpose: record.purpose };
      try {
        const found = await this.#existing(zone.id, record.type, record.name);
        const value = record.type === 'TXT' ? record.value : record.value.toLowerCase().replace(/\.$/, '');
        const matches = (r: ExistingRecord) =>
          record.type === 'TXT'
            ? unquote(r.content) === value
            : sameName(r.content, value) && (record.type !== 'MX' || r.priority === record.priority);
        if (found.some(matches)) {
          results.push({ ...base, outcome: 'exists', detail: null });
          continue;
        }
        // Já existe outro valor no mesmo nome: não mexemos (o cliente decide).
        const clash =
          record.purpose === 'dmarc'
            ? found.some((r) => unquote(r.content).toLowerCase().startsWith('v=dmarc1'))
            : record.purpose === 'mail_from_spf'
              ? found.some((r) => unquote(r.content).toLowerCase().startsWith('v=spf1'))
              : found.length > 0;
        if (clash) {
          results.push({
            ...base,
            outcome: record.purpose === 'dmarc' ? 'skipped' : 'conflict',
            detail:
              record.purpose === 'dmarc'
                ? 'O domínio já tem DMARC; mantivemos o seu.'
                : `Já existe um registro ${record.type} neste nome com outro valor; ajuste manualmente.`,
          });
          continue;
        }
        await this.#call('POST', `/zones/${encodeURIComponent(zone.id)}/dns_records`, {
          type: record.type,
          name: record.name,
          content: record.type === 'TXT' ? `"${record.value}"` : record.value,
          ttl: 1,
          ...(record.type === 'CNAME' ? { proxied: false } : {}),
          ...(record.type === 'MX' ? { priority: record.priority ?? 10 } : {}),
          comment: 'Argos Mail (envio de email)',
        });
        results.push({ ...base, outcome: 'created', detail: null });
      } catch (error) {
        if (error instanceof CloudflareError && error.kind === 'auth') throw error;
        results.push({ ...base, outcome: 'error', detail: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }
}
