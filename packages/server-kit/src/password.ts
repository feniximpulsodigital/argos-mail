/**
 * Senhas com argon2id (ADR-0012), usando o `crypto.argon2` nativo do Node 26. O resultado segue o
 * formato PHC: `$argon2id$v=19$m=<KiB>,t=<passes>,p=<paralelismo>$<salt>$<hash>` (base64 sem padding).
 */
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Argon2Params {
  /** Memória em KiB. */
  memory: number;
  passes: number;
  parallelism: number;
}

/** Parâmetros padrão (recomendação OWASP para argon2id: 19 MiB, 2 passes, paralelismo 1). */
export const DEFAULT_ARGON2_PARAMS: Argon2Params = { memory: 19_456, passes: 2, parallelism: 1 };

const TAG_LENGTH = 32;
const SALT_LENGTH = 16;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

function derive(password: string, salt: Buffer, params: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: salt, tagLength: TAG_LENGTH, ...params }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

const b64 = (buffer: Buffer) => buffer.toString('base64').replace(/=+$/, '');

export async function hashPassword(password: string, params: Argon2Params = DEFAULT_ARGON2_PARAMS): Promise<string> {
  if (password.length > MAX_PASSWORD_LENGTH) throw new RangeError('senha longa demais');
  const salt = randomBytes(SALT_LENGTH);
  const hash = await derive(password, salt, params);
  return `$argon2id$v=19$m=${String(params.memory)},t=${String(params.passes)},p=${String(params.parallelism)}$${b64(salt)}$${b64(hash)}`;
}

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const match = PHC.exec(encoded);
  if (!match || password.length > MAX_PASSWORD_LENGTH) return false;
  const [, memory, passes, parallelism, salt, hash] = match;
  const expected = Buffer.from(hash ?? '', 'base64');
  const actual = await derive(password, Buffer.from(salt ?? '', 'base64'), {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
  });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Regras mínimas de senha. Devolve a lista de problemas (vazia = ok). */
export function passwordProblems(password: string): string[] {
  const problems: string[] = [];
  if (password.length < MIN_PASSWORD_LENGTH) problems.push(`mínimo de ${String(MIN_PASSWORD_LENGTH)} caracteres`);
  if (password.length > MAX_PASSWORD_LENGTH) problems.push(`máximo de ${String(MAX_PASSWORD_LENGTH)} caracteres`);
  if (new Set(password).size < 5) problems.push('use caracteres mais variados');
  return problems;
}
