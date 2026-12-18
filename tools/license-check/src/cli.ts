#!/usr/bin/env node
/**
 * Verificação de licenças (ADR-0008). Falha (código 1) se alguma dependência violar a política.
 *
 *   node tools/license-check/src/cli.ts
 *   node tools/license-check/src/cli.ts --production <arquivo.json> --all <arquivo.json>
 *
 * Sem argumentos, consulta `pnpm licenses list --json -r` (todas) e `... --prod` (produção).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { evaluate, type PnpmLicenseReport } from './policy.ts';

function pnpmReport(extraArgs: string[]): PnpmLicenseReport {
  const output = execFileSync('pnpm', ['licenses', 'list', '--json', '-r', ...extraArgs], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  return JSON.parse(output) as PnpmLicenseReport;
}

function fileReport(path: string): PnpmLicenseReport {
  return JSON.parse(readFileSync(path, 'utf8')) as PnpmLicenseReport;
}

const { values } = parseArgs({
  options: {
    production: { type: 'string' },
    all: { type: 'string' },
  },
});

const production = values.production ? fileReport(values.production) : pnpmReport(['--prod']);
const all = values.all ? fileReport(values.all) : pnpmReport([]);
const result = evaluate(production, all);

const out = (line: string) => process.stdout.write(`${line}\n`);

out(`Pacotes de terceiros verificados: ${String(result.checkedPackages)}`);
for (const used of result.exceptionsUsed) {
  out(`  exceção de build: ${used.package} (${used.license}) — ${used.reason}`);
}

if (result.violations.length > 0) {
  out(`\n✖ ${String(result.violations.length)} violação(ões) da política de licenças (ADR-0008):`);
  for (const v of result.violations) {
    out(`  - ${v.package}@${v.versions.join(', ')} [${v.license}] (${v.scope}): ${v.reason}`);
  }
  process.exitCode = 1;
} else {
  out('✔ Todas as licenças estão de acordo com a política (ADR-0008).');
}
