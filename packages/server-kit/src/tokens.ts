import { createHash, randomBytes } from 'node:crypto';

/** Token aleatório opaco (sessões, convites, ativação). Só o hash vai para o banco (ADR-0012). */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
