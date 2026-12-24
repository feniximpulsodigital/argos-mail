/**
 * Sobe o Asaas fake do E2E (o master do E2E aponta `ASAAS_BASE_URL` para ele). Roda o código-fonte do
 * master com a condição `@argos/source` (ele nunca entra no build de produção).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { FAKE_ASAAS_KEY, FAKE_ASAAS_PORT, REPO_ROOT } from './settings.ts';

const fake = spawn(
  process.execPath,
  ['--conditions=@argos/source', path.join(REPO_ROOT, 'apps', 'master', 'src', 'asaas', 'fake-server.ts')],
  {
    cwd: path.join(REPO_ROOT, 'apps', 'master'),
    env: { ...process.env, ASAAS_FAKE_PORT: String(FAKE_ASAAS_PORT), ASAAS_FAKE_API_KEY: FAKE_ASAAS_KEY },
    stdio: 'inherit',
  },
);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => fake.kill(signal));
}
fake.on('exit', (code) => process.exit(code ?? 0));
