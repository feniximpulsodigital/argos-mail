/**
 * Sobe o master do E2E (comando `webServer` do Playwright): recria o banco descartável, limpa silos de
 * execuções anteriores, cria o owner pela CLI e inicia o build de produção do master (`dist/`).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import {
  ADMIN_DATABASE_URL,
  E2E_DATABASE,
  E2E_DATABASE_URL,
  FAKE_ASAAS_URL,
  MASTER_PORT,
  MASTER_URL,
  OWNER,
  REPO_ROOT,
  SITE_URL,
} from './settings.ts';
import { removeE2eSilos } from './silos.ts';

const masterDir = path.join(REPO_ROOT, 'apps', 'master');

const admin = new pg.Client({ connectionString: ADMIN_DATABASE_URL });
try {
  await admin.connect();
} catch (error) {
  throw new Error('Postgres do master indisponível em localhost:5432. Rode `pnpm dev:infra` antes do E2E.', {
    cause: error,
  });
}
await admin.query(`drop database if exists ${E2E_DATABASE} with (force)`);
await admin.query(`create database ${E2E_DATABASE}`);
await admin.end();

removeE2eSilos();

const env = {
  ...process.env,
  NODE_ENV: 'development',
  LOG_LEVEL: process.env['E2E_LOG_LEVEL'] ?? 'warn',
  PORT: String(MASTER_PORT),
  DATABASE_URL: E2E_DATABASE_URL,
  MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  COOKIE_SECURE: 'false',
  WEB_ROOT: path.join(masterDir, 'dist', 'web'),
  SMTP_URL: 'smtp://localhost:1025',
  // Os silos (containers) enviam pelo Mailpit do host: SES fake, nada sai de verdade.
  SILO_SMTP_URL: 'smtp://host.docker.internal:1025',
  SILO_BASE_DOMAIN: 'localhost',
  SILO_PUBLIC_SCHEME: 'http',
  ENGINE_IMAGE: 'argos-engine:dev',
  MASTER_INTERNAL_URL: `http://host.docker.internal:${MASTER_PORT}`,
  RUN_WORKERS: 'true',
  // Cobrança: Asaas fake local (nunca o de verdade) e o site do E2E como origem do checkout.
  MASTER_PUBLIC_URL: MASTER_URL,
  ASAAS_BASE_URL: `${FAKE_ASAAS_URL}/v3`,
  SITE_URL,
  PUBLIC_SITE_ORIGINS: SITE_URL,
};

execFileSync(
  process.execPath,
  ['dist/server/users/cli.js', '--email', OWNER.email, '--name', OWNER.name, '--role', 'owner'],
  { cwd: masterDir, env: { ...env, ARGOS_NEW_USER_PASSWORD: OWNER.password }, stdio: 'inherit' },
);

const master = spawn(process.execPath, ['dist/server/main.js'], { cwd: masterDir, env, stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => master.kill(signal));
}
master.on('exit', (code) => process.exit(code ?? 0));
