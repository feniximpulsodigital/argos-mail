/**
 * Criptografia de segredos guardados em banco (ADR-0012): AES-256-GCM, nonce aleatório por valor e
 * versão da chave no envelope, para permitir rotação:  `v<versão>:<nonce>:<cifrado>:<tag>` (base64url).
 * As chaves vêm de variáveis de ambiente e nunca são gravadas no banco.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

export class SecretBoxError extends Error {
  override readonly name = 'SecretBoxError';
}

/** Lê uma chave de 32 bytes em base64/base64url. */
export function parseEncryptionKey(value: string, label = 'chave'): Buffer {
  const key = Buffer.from(value.trim(), 'base64url');
  if (key.length !== KEY_BYTES) {
    throw new SecretBoxError(`${label} precisa ter 32 bytes em base64url (tem ${String(key.length)})`);
  }
  return key;
}

export function generateEncryptionKey(): string {
  return randomBytes(KEY_BYTES).toString('base64url');
}

export interface SecretBoxKeys {
  /** Versão usada para cifrar. */
  current: number;
  /** Todas as versões aceitas para decifrar (a atual e as anteriores, durante uma rotação). */
  keys: ReadonlyMap<number, Buffer>;
}

export class SecretBox {
  readonly #keys: SecretBoxKeys;

  constructor(keys: SecretBoxKeys) {
    if (!keys.keys.has(keys.current)) throw new SecretBoxError('a versão atual da chave não foi fornecida');
    this.#keys = keys;
  }

  /** Atalho para uma única chave (versão 1). */
  static fromKey(key: string): SecretBox {
    return new SecretBox({ current: 1, keys: new Map([[1, parseEncryptionKey(key)]]) });
  }

  encrypt(plaintext: string): string {
    const key = this.#keys.keys.get(this.#keys.current);
    if (!key) throw new SecretBoxError('chave atual ausente');
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [
      `v${String(this.#keys.current)}`,
      nonce.toString('base64url'),
      encrypted.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
    ].join(':');
  }

  decrypt(envelope: string): string {
    const [versionPart, noncePart, dataPart, tagPart, ...rest] = envelope.split(':');
    if (!versionPart || noncePart === undefined || dataPart === undefined || !tagPart || rest.length > 0) {
      throw new SecretBoxError('envelope de segredo inválido');
    }
    const version = Number(versionPart.slice(1));
    const key = this.#keys.keys.get(version);
    if (!versionPart.startsWith('v') || !key) throw new SecretBoxError(`versão de chave desconhecida: ${versionPart}`);
    try {
      const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(noncePart, 'base64url'));
      decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      throw new SecretBoxError('não foi possível decifrar o segredo (chave errada ou dado adulterado)');
    }
  }

  /** Indica se o envelope foi cifrado com uma chave antiga e precisa ser recifrado. */
  needsRotation(envelope: string): boolean {
    return !envelope.startsWith(`v${String(this.#keys.current)}:`);
  }
}
