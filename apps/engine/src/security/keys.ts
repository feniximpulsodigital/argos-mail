/**
 * Chaves do silo derivadas de `SILO_ENCRYPTION_KEY` (ADR-0012): a chave nunca vai para o banco.
 * - cofre AES-256-GCM para segredos (TOTP, Turnstile, provedores);
 * - HMAC do email para a memória de supressão (sobrevive à exclusão do contato, seção 5.2);
 * - assinatura dos links públicos (central de preferências, descadastro, confirmação).
 * Cada uso tem a própria subchave (HKDF), para que uma não sirva no lugar da outra.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { parseEncryptionKey, SecretBox } from '@argos/server-kit';

function derive(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `argos-mail:${info}`, 32));
}

export class SiloKeys {
  readonly secretBox: SecretBox;
  readonly #suppression: Buffer;
  readonly #links: Buffer;

  constructor(encryptionKey: string) {
    const master = parseEncryptionKey(encryptionKey, 'SILO_ENCRYPTION_KEY');
    this.secretBox = SecretBox.fromKey(encryptionKey);
    this.#suppression = derive(master, 'suppression-hash');
    this.#links = derive(master, 'public-links');
  }

  /** HMAC-SHA256 do email normalizado (mesmo email → mesmo hash; sem a chave, não dá para reverter). */
  emailHash(email: string): string {
    return createHmac('sha256', this.#suppression).update(email.trim().toLowerCase()).digest('hex');
  }

  /** Link público assinado: `<carga base64url>.<assinatura>`. */
  signLink(payload: Record<string, string>): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', this.#links).update(body).digest('base64url').slice(0, 32);
    return `${body}.${signature}`;
  }

  verifyLink(token: string): Record<string, string> | null {
    const [body, signature, ...rest] = token.split('.');
    if (!body || !signature || rest.length > 0) return null;
    const expected = createHmac('sha256', this.#links).update(body).digest('base64url').slice(0, 32);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null) return null;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') out[key] = value;
      return out;
    } catch {
      return null;
    }
  }
}
