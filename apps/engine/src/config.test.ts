import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.ts';

const base = {
  DATABASE_URL: 'postgres://argos:argos@localhost:5432/argos_engine',
  INTERNAL_API_SECRETS: 'segredo-interno-de-teste-com-32-caracteres',
  SILO_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
};

describe('loadConfig', () => {
  it('aplica os padrões', () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({ PORT: 3000, INTERNAL_PORT: 3001, ENGINE_ROLE: 'all', LOG_LEVEL: 'info' });
    expect(config.INTERNAL_API_SECRETS).toEqual([base.INTERNAL_API_SECRETS]);
  });

  it('aceita dois segredos durante uma rotação', () => {
    const config = loadConfig({
      ...base,
      INTERNAL_API_SECRETS: `${base.INTERNAL_API_SECRETS}, segredo-anterior-tambem-com-32-caracteres`,
    });
    expect(config.INTERNAL_API_SECRETS).toHaveLength(2);
  });

  it('recusa segredo curto e banco ausente, listando os problemas', () => {
    expect(() => loadConfig({ INTERNAL_API_SECRETS: 'curto' })).toThrow(/DATABASE_URL[\s\S]*INTERNAL_API_SECRETS/);
  });

  it('exige a chave de criptografia do silo', () => {
    const { SILO_ENCRYPTION_KEY: _key, ...withoutKey } = base;
    expect(() => loadConfig(withoutKey)).toThrow(/SILO_ENCRYPTION_KEY/);
  });

  it('recusa URL de banco que não é Postgres', () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: 'mysql://localhost/db' })).toThrow(/DATABASE_URL/);
  });
});
