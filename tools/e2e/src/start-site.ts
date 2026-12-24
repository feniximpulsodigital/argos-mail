/**
 * Sobe o site de vendas do E2E: build estático apontando para o master do E2E e `astro preview`.
 */
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { MASTER_URL, REPO_ROOT, SITE_PORT } from './settings.ts';

const siteDir = path.join(REPO_ROOT, 'apps', 'site');
const astro = path.join(siteDir, 'node_modules', 'astro', 'bin', 'astro.mjs');
const env = { ...process.env, PUBLIC_MASTER_API_URL: MASTER_URL };

execFileSync(process.execPath, [astro, 'build'], { cwd: siteDir, env, stdio: 'inherit' });

const site = spawn(process.execPath, [astro, 'preview', '--port', String(SITE_PORT), '--host', 'localhost'], {
  cwd: siteDir,
  env,
  stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => site.kill(signal));
}
site.on('exit', (code) => process.exit(code ?? 0));
