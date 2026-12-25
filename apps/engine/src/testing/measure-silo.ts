/**
 * Medição de capacidade de um silo real (critério da Fase 10): sobe a imagem de produção do engine com
 * PostgreSQL 18 e Mailpit no Docker local, cria a conta pela API interna e mede RAM/CPU com `docker stats`
 * em três momentos: ocioso, sob carga (importação de 50 mil contatos + API) e ocioso depois da carga.
 *
 *   docker build -f infra/docker/node-app.Dockerfile --build-arg APP=engine -t argos-engine:medicao .
 *   pnpm --filter @argos/engine measure:silo [imagem]
 *
 * Os containers são removidos no fim. Nada sai da máquina (emails vão para o Mailpit do próprio teste).
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateEncryptionKey } from '@argos/server-kit';
import { signRequest } from '@argos/shared/internal-api';
import { bootstrapBody, OWNER_PASSWORD, tokenFromUrl } from './harness.ts';

const IMAGE = process.argv[2] ?? 'argos-engine:medicao';
const NET = 'argos-medicao';
const DB = 'argos-medicao-db';
const MAIL = 'argos-medicao-mail';
const ENGINE = 'argos-medicao-engine';
const PUBLIC = 'http://127.0.0.1:3900';
const INTERNAL = 'http://127.0.0.1:3901';
const SECRET = randomBytes(32).toString('base64url');
const IMPORT_ROWS = 50_000;

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

function cleanup(): void {
  for (const name of [ENGINE, MAIL, DB]) {
    try {
      docker('rm', '-f', name);
    } catch {
      // não existia
    }
  }
  try {
    docker('network', 'rm', NET);
  } catch {
    // não existia
  }
}

const UNITS: Record<string, number> = {
  B: 1 / 1024 / 1024,
  KiB: 1 / 1024,
  MiB: 1,
  GiB: 1024,
  kB: 1 / 1000,
  MB: 1,
  GB: 1000,
};

function toMiB(value: string): number {
  const match = /^([\d.]+)\s*([A-Za-z]+)$/.exec(value.trim());
  if (!match) return Number.NaN;
  return Number(match[1]) * (UNITS[match[2] ?? 'MiB'] ?? 1);
}

interface Sample {
  cpu: number;
  memMiB: number;
}

const execFileAsync = promisify(execFile);

async function stats(): Promise<Record<string, Sample>> {
  const { stdout } = await execFileAsync('docker', [
    'stats',
    '--no-stream',
    '--format',
    '{{.Name}};{{.CPUPerc}};{{.MemUsage}}',
    ENGINE,
    DB,
  ]);
  const out = stdout.trim();
  const result: Record<string, Sample> = {};
  for (const line of out.split('\n')) {
    const [name, cpu, mem] = line.split(';');
    if (!name || !cpu || !mem) continue;
    result[name] = { cpu: Number(cpu.replace('%', '')), memMiB: toMiB(mem.split('/')[0] ?? '') };
  }
  return result;
}

interface Summary {
  samples: number;
  engine: { memAvgMiB: number; memMaxMiB: number; cpuAvgPct: number; cpuMaxPct: number };
  database: { memAvgMiB: number; memMaxMiB: number; cpuAvgPct: number; cpuMaxPct: number };
}

function summarize(samples: Record<string, Sample>[]): Summary {
  const pick = (name: string) => {
    const list = samples.map((s) => s[name]).filter((s): s is Sample => s !== undefined);
    const avg = (values: number[]) =>
      Math.round((values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)) * 10) / 10;
    return {
      memAvgMiB: avg(list.map((s) => s.memMiB)),
      memMaxMiB: Math.round(Math.max(...list.map((s) => s.memMiB)) * 10) / 10,
      cpuAvgPct: avg(list.map((s) => s.cpu)),
      cpuMaxPct: Math.round(Math.max(...list.map((s) => s.cpu)) * 10) / 10,
    };
  };
  return { samples: samples.length, engine: pick(ENGINE), database: pick(DB) };
}

async function sampleWhile(running: () => boolean, minSamples: number): Promise<Summary> {
  const samples: Record<string, Sample>[] = [];
  while (running() || samples.length < minSamples) samples.push(await stats());
  return summarize(samples);
}

async function waitHealthy(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(`${PUBLIC}/health`);
      if (response.ok) return;
    } catch {
      // ainda subindo
    }
    await sleep(1000);
  }
  throw new Error(`o engine não ficou saudável:\n${docker('logs', '--tail', '50', ENGINE)}`);
}

async function main(): Promise<void> {
  cleanup();
  docker('network', 'create', NET);
  docker('run', '-d', '--name', DB, '--network', NET, '-e', 'POSTGRES_PASSWORD=medicao', 'postgres:18-alpine');
  docker('run', '-d', '--name', MAIL, '--network', NET, 'axllent/mailpit:latest');
  await sleep(4000);
  docker(
    'run',
    '-d',
    '--name',
    ENGINE,
    '--network',
    NET,
    '-p',
    '3900:3000',
    '-p',
    '3901:3001',
    '-e',
    `DATABASE_URL=postgres://postgres:medicao@${DB}:5432/postgres`,
    '-e',
    `INTERNAL_API_SECRETS=${SECRET}`,
    '-e',
    `SILO_ENCRYPTION_KEY=${generateEncryptionKey()}`,
    '-e',
    `SMTP_URL=smtp://${MAIL}:1025`,
    '-e',
    `PUBLIC_URL=${PUBLIC}`,
    '-e',
    'COOKIE_SECURE=false',
    IMAGE,
  );
  await waitHealthy();

  const body = JSON.stringify(bootstrapBody({ contacts: null }));
  const headers = signRequest(SECRET, { method: 'POST', pathWithQuery: '/internal/bootstrap', body });
  const boot = await fetch(`${INTERNAL}/internal/bootstrap`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  if (!boot.ok) throw new Error(`bootstrap: ${String(boot.status)} ${await boot.text()}`);
  const { activation_url: url } = (await boot.json()) as { activation_url: string };
  const activation = await fetch(`${PUBLIC}/console-api/activation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: tokenFromUrl(url), password: OWNER_PASSWORD }),
  });
  if (!activation.ok) throw new Error(`ativação: ${await activation.text()}`);
  const cookie =
    (activation.headers.getSetCookie().find((c) => c.startsWith('argos_session=')) ?? '').split(';')[0] ?? '';
  const session = (await (await fetch(`${PUBLIC}/console-api/session`, { headers: { cookie } })).json()) as {
    csrf_token: string;
    workspaces: { id: string }[];
  };
  const auth = { cookie, 'x-argos-csrf': session.csrf_token, 'x-argos-workspace': session.workspaces[0]?.id ?? '' };

  process.stdout.write('silo no ar; medindo ocioso (60 s)…\n');
  await sleep(30_000);
  const idleUntil = Date.now() + 30_000;
  const idle = await sampleWhile(() => Date.now() < idleUntil, 5);

  process.stdout.write(`carga: importação de ${String(IMPORT_ROWS)} contatos + API (~9 req/s)…\n`);
  const lines = ['email,nome'];
  for (let i = 0; i < IMPORT_ROWS; i++) lines.push(`pessoa${String(i)}@medicao.test,Pessoa ${String(i)}`);
  let loading = true;
  let requests = 0;
  const started = Date.now();
  const importJob = (async () => {
    const upload = await fetch(`${PUBLIC}/v1/contact-imports?filename=carga.csv`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/csv' },
      body: `${lines.join('\n')}\n`,
    });
    const { id, suggested_mapping: columns } = (await upload.json()) as {
      id: string;
      suggested_mapping: Record<string, string>;
    };
    await fetch(`${PUBLIC}/v1/contact-imports/${id}/mapping`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ columns, list_ids: [] }),
    });
    for (;;) {
      const report = (await (await fetch(`${PUBLIC}/v1/contact-imports/${id}`, { headers: auth })).json()) as {
        status: string;
      };
      if (report.status === 'completed' || report.status === 'failed') return report.status;
      await sleep(1000);
    }
  })();
  const apiLoad = Promise.all(
    [0, 1, 2, 3].map(async (worker) => {
      let n = 0;
      while (loading) {
        const create = n % 2 === 0;
        await fetch(`${PUBLIC}/v1/contacts${create ? '' : '?limit=50'}`, {
          method: create ? 'POST' : 'GET',
          headers: { ...auth, 'content-type': 'application/json' },
          ...(create ? { body: JSON.stringify({ email: `api${String(worker)}-${String(n)}@medicao.test` }) } : {}),
        });
        requests += 1;
        n += 1;
        await sleep(400);
      }
    }),
  );
  const minUntil = Date.now() + 60_000;
  let importStatus = 'running';
  void importJob.then((status) => {
    importStatus = status;
  });
  const active = await sampleWhile(() => importStatus === 'running' || Date.now() < minUntil, 10);
  loading = false;
  await apiLoad;
  const loadSeconds = (Date.now() - started) / 1000;

  process.stdout.write('depois da carga; medindo ocioso (60 s)…\n');
  await sleep(30_000);
  const afterUntil = Date.now() + 30_000;
  const after = await sampleWhile(() => Date.now() < afterUntil, 5);

  const report = {
    image: IMAGE,
    measured_at: new Date().toISOString(),
    idle,
    active: { ...active, seconds: Math.round(loadSeconds), import: importStatus, api_requests: requests },
    after_load: after,
  };
  process.stdout.write(`\n[medição] ${JSON.stringify(report, null, 2)}\n`);
}

try {
  await main();
} finally {
  cleanup();
}
