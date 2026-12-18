import { describe, expect, it } from 'vitest';
import { hashPassword, passwordProblems, verifyPassword } from './password.ts';
import { generateEncryptionKey, SecretBox, SecretBoxError } from './secret-box.ts';
import { generateToken, hashToken } from './tokens.ts';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  timeStep,
  totpAt,
  totpUri,
  verifyTotp,
} from './totp.ts';

describe('SecretBox (AES-256-GCM)', () => {
  it('cifra e decifra, com nonce diferente a cada vez', () => {
    const box = SecretBox.fromKey(generateEncryptionKey());
    const a = box.encrypt('token-do-asaas');
    const b = box.encrypt('token-do-asaas');
    expect(a).not.toBe(b);
    expect(a.startsWith('v1:')).toBe(true);
    expect(box.decrypt(a)).toBe('token-do-asaas');
  });

  it('recusa dado adulterado e chave errada', () => {
    const box = SecretBox.fromKey(generateEncryptionKey());
    const envelope = box.encrypt('segredo');
    const parts = envelope.split(':');
    parts[2] = Buffer.from('outro').toString('base64url');
    expect(() => box.decrypt(parts.join(':'))).toThrow(SecretBoxError);
    expect(() => SecretBox.fromKey(generateEncryptionKey()).decrypt(envelope)).toThrow(SecretBoxError);
  });

  it('decifra com a chave anterior durante uma rotação e indica a necessidade de recifrar', () => {
    const oldKey = Buffer.from(generateEncryptionKey(), 'base64url');
    const newKey = Buffer.from(generateEncryptionKey(), 'base64url');
    const old = new SecretBox({ current: 1, keys: new Map([[1, oldKey]]) });
    const rotated = new SecretBox({
      current: 2,
      keys: new Map([
        [1, oldKey],
        [2, newKey],
      ]),
    });
    const envelope = old.encrypt('valor');
    expect(rotated.decrypt(envelope)).toBe('valor');
    expect(rotated.needsRotation(envelope)).toBe(true);
    expect(rotated.needsRotation(rotated.encrypt('valor'))).toBe(false);
  });

  it('exige chave de 32 bytes', () => {
    expect(() => SecretBox.fromKey('curta')).toThrow(/32 bytes/);
  });
});

describe('senhas (argon2id)', () => {
  it('gera hash PHC e confere a senha', async () => {
    const hash = await hashPassword('uma senha bem longa 123');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    await expect(verifyPassword('uma senha bem longa 123', hash)).resolves.toBe(true);
    await expect(verifyPassword('uma senha bem longa 124', hash)).resolves.toBe(false);
    await expect(verifyPassword('x', 'não é um hash')).resolves.toBe(false);
  });

  it('aponta senhas fracas', () => {
    expect(passwordProblems('curta')).not.toHaveLength(0);
    expect(passwordProblems('aaaaaaaaaaaaaaa')).toContain('use caracteres mais variados');
    expect(passwordProblems('cavalo correto bateria grampo')).toEqual([]);
  });
});

describe('TOTP (RFC 6238)', () => {
  // Segredo ASCII "12345678901234567890" dos vetores de teste da RFC 6238 (SHA-1, 8 dígitos).
  const rfcSecret = Buffer.from('12345678901234567890');

  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
  ])('confere o vetor da RFC em t=%i', (seconds, expected) => {
    expect(totpAt(rfcSecret, timeStep(new Date(seconds * 1000)), 8)).toBe(expected);
  });

  it('base32 ida e volta', () => {
    const data = Buffer.from('12345678901234567890');
    expect(base32Encode(data)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(base32Encode(data))).toEqual(data);
  });

  it('aceita o código atual e o vizinho, e recusa reuso', () => {
    const secret = generateTotpSecret();
    const at = new Date('2026-12-18T12:00:10Z');
    const code = totpAt(base32Decode(secret), timeStep(at));
    const check = verifyTotp(secret, code, { at });
    expect(check).not.toBeNull();
    expect(verifyTotp(secret, code, { at: new Date(at.getTime() + 30_000) })).not.toBeNull();
    expect(verifyTotp(secret, code, { at: new Date(at.getTime() + 90_000) })).toBeNull();
    expect(verifyTotp(secret, code, { at, lastUsedStep: check?.step ?? null })).toBeNull();
    expect(verifyTotp(secret, '12345', { at })).toBeNull();
  });

  it('gera URI otpauth e códigos de recuperação', () => {
    expect(totpUri({ secret: 'ABC', account: 'dono@example.com', issuer: 'Argos Mail' })).toBe(
      'otpauth://totp/Argos%20Mail%3Adono%40example.com?secret=ABC&issuer=Argos+Mail&algorithm=SHA1&digits=6&period=30',
    );
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
  });
});

describe('tokens', () => {
  it('gera tokens únicos e hash estável', () => {
    const token = generateToken();
    expect(token).not.toBe(generateToken());
    expect(hashToken(token)).toBe(hashToken(token));
    expect(hashToken(token)).toHaveLength(64);
  });
});
