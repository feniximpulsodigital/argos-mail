/**
 * Chamadas HTTP para URLs informadas pelo cliente (webhook das automações; depois, webhooks de saída e
 * a URL base de IA). Um único validador (ADR-0012): só http(s), sem usuário/senha na URL, e o endereço
 * **resolvido** não pode ser privado, loopback, link-local (metadata da nuvem) ou reservado. A checagem
 * é feita no `lookup` da própria conexão, então um DNS que muda entre a validação e a conexão (DNS
 * rebinding) não escapa. Redirecionamentos não são seguidos.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** O endereço é de rede privada, local ou reservada (não pode receber chamada a pedido do cliente). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return true;
  // IPv4 dentro de IPv6 (::ffff:127.0.0.1, ::127.0.0.1): vale a regra do IPv4.
  const mapped = /^(?:::ffff:|::)(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  if (mapped) return blocked.check(mapped, 'ipv4');
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1] ?? '0', 16);
    const low = Number.parseInt(hexMapped[2] ?? '0', 16);
    return blocked.check(`${String(high >> 8)}.${String(high & 255)}.${String(low >> 8)}.${String(low & 255)}`, 'ipv4');
  }
  return blocked.check(address, 'ipv6');
}

/**
 * Metadata da nuvem (credenciais da máquina): bloqueado **sempre**, mesmo com redes privadas liberadas
 * em dev. 169.254.0.0/16 cobre AWS, GCP, Azure, Oracle e DigitalOcean; fd00:ec2::254 é o IPv6 da AWS.
 */
const metadata = new BlockList();
metadata.addSubnet('169.254.0.0', 16, 'ipv4');
metadata.addAddress('100.100.100.200', 'ipv4');
metadata.addAddress('fd00:ec2::254', 'ipv6');
const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);

export function isMetadataAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return metadata.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^(?:::ffff:|::)(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  if (mapped) return metadata.check(mapped, 'ipv4');
  return metadata.check(address, 'ipv6');
}

export interface OutboundPolicy {
  /** Só em desenvolvimento e testes (o alvo é um servidor local). */
  allowPrivateNetworks: boolean;
}

export const STRICT_POLICY: OutboundPolicy = { allowPrivateNetworks: false };

export class OutboundError extends Error {
  override readonly name = 'OutboundError';
  /** Vale tentar de novo (rede, timeout, 5xx, 429) ou não (URL recusada, 4xx). */
  readonly retryable: boolean;
  readonly status: number | null;

  constructor(message: string, retryable: boolean, status: number | null = null) {
    super(message);
    this.retryable = retryable;
    this.status = status;
  }
}

/** Valida a URL antes de qualquer conexão (formato e IP literal). O DNS é conferido na conexão. */
export function checkOutboundUrl(raw: string, policy: OutboundPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundError('URL inválida.', false);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new OutboundError('Só URLs http ou https.', false);
  }
  if (url.username || url.password) throw new OutboundError('A URL não pode ter usuário e senha.', false);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (METADATA_HOSTS.has(host.toLowerCase().replace(/\.$/, '')) || (isIP(host) !== 0 && isMetadataAddress(host))) {
    throw new OutboundError('O endereço da URL é de metadata da nuvem.', false);
  }
  if (!policy.allowPrivateNetworks) {
    if (isIP(host) !== 0 && isBlockedAddress(host)) {
      throw new OutboundError('O endereço da URL é de uma rede privada ou reservada.', false);
    }
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
      throw new OutboundError('O endereço da URL é de uma rede privada ou reservada.', false);
    }
  }
  return url;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function safeLookup(policy: OutboundPolicy) {
  return (hostname: string, options: { all?: boolean }, callback: LookupCallback) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      const list = addresses;
      const refused = policy.allowPrivateNetworks
        ? list.some((a) => isMetadataAddress(a.address))
        : list.some((a) => isBlockedAddress(a.address));
      if (refused) {
        callback(
          Object.assign(new Error('O endereço resolvido é de uma rede privada ou reservada.'), { code: 'EBLOCKED' }),
          [],
        );
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]?.address ?? '', list[0]?.family ?? 4);
    });
  };
}

export interface OutboundResponse {
  status: number;
  /** Até 4 KB da resposta (para o histórico). */
  body: string;
}

const MAX_RESPONSE_BYTES = 4096;

/** POST com corpo pronto; 2xx resolve, o resto vira `OutboundError`. */
export function postOutbound(
  raw: string,
  body: string,
  headers: Record<string, string>,
  options: { policy: OutboundPolicy; timeoutMs?: number },
): Promise<OutboundResponse> {
  return requestOutbound('POST', raw, body, headers, options).then(({ status, body: text }) => {
    if (status >= 200 && status < 300) return { status, body: text.slice(0, MAX_RESPONSE_BYTES) };
    const retryable = status >= 500 || status === 429 || status === 408;
    throw new OutboundError(`O destino respondeu ${String(status)}.`, retryable, status);
  });
}

/** GET de um JSON pequeno (documento de metadados de cliente OAuth, por exemplo). */
export async function getOutboundJson(
  raw: string,
  options: { policy: OutboundPolicy; timeoutMs?: number; maxBytes?: number },
): Promise<unknown> {
  const response = await requestOutbound('GET', raw, null, { accept: 'application/json' }, options);
  if (response.status < 200 || response.status >= 300) {
    throw new OutboundError(`O destino respondeu ${String(response.status)}.`, response.status >= 500, response.status);
  }
  if (response.truncated) throw new OutboundError('Resposta grande demais.', false);
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    throw new OutboundError('A resposta não é um JSON válido.', false);
  }
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

/**
 * Requisição HTTP(S) a uma URL informada pelo cliente: só endereços públicos (conferidos na
 * resolução do DNS, contra DNS rebinding), sem seguir redirecionamentos, com tempo e tamanho
 * máximos. Qualquer status volta como resposta; falha de rede vira `OutboundError`.
 */
export function requestOutbound(
  method: string,
  raw: string,
  body: string | null,
  headers: Record<string, string>,
  options: { policy: OutboundPolicy; timeoutMs?: number; maxBytes?: number },
): Promise<RawResponse> {
  let url: URL;
  try {
    url = checkOutboundUrl(raw, options.policy);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new OutboundError(String(error), false));
  }
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method,
        headers: body === null ? headers : { ...headers, 'content-length': Buffer.byteLength(body).toString() },
        lookup: safeLookup(options.policy) as unknown as typeof dnsLookup,
        timeout: options.timeoutMs ?? 10_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          if (size < maxBytes) chunks.push(chunk);
          size += chunk.length;
        });
        response.on('end', () => {
          const responseHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === 'string') responseHeaders[name] = value;
            else if (Array.isArray(value)) responseHeaders[name] = value.join(', ');
          }
          resolve({
            status: response.statusCode ?? 0,
            headers: responseHeaders,
            body: Buffer.concat(chunks).toString('utf8').slice(0, maxBytes),
            truncated: size > maxBytes,
          });
        });
        response.on('error', (error) => {
          reject(new OutboundError(`Falha ao ler a resposta: ${error.message}`, true));
        });
      },
    );
    request.on('timeout', () => {
      request.destroy(new OutboundError('Tempo esgotado esperando o destino.', true));
    });
    request.on('error', (error: NodeJS.ErrnoException) => {
      if (error instanceof OutboundError) reject(error);
      else if (error.code === 'EBLOCKED') reject(new OutboundError(error.message, false));
      else reject(new OutboundError(`Falha de conexão: ${error.message}`, true));
    });
    request.end(body ?? undefined);
  });
}

/**
 * `fetch` com a mesma proteção SSRF, para SDKs que aceitam um `fetch` próprio (provedor de IA
 * compatível com OpenAI numa URL informada pelo cliente). Lê a resposta inteira (sem streaming).
 */
export function safeFetch(policy: OutboundPolicy, options: { timeoutMs?: number; maxBytes?: number } = {}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const body = request.body ? await request.text() : null;
    const response = await requestOutbound(request.method, request.url, body, headers, {
      policy,
      timeoutMs: options.timeoutMs ?? 120_000,
      maxBytes: options.maxBytes ?? 8 * 1024 * 1024,
    });
    if (response.truncated) throw new OutboundError('Resposta grande demais.', false);
    return new Response(response.status === 204 ? null : response.body, {
      status: response.status,
      headers: response.headers,
    });
  };
}
