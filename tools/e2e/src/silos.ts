/**
 * Remove os silos que o E2E criou no Docker local (containers, volume do banco e rede), pelo prefixo
 * do projeto. Silos de desenvolvimento, com outros slugs, não são tocados.
 */
import { execFileSync } from 'node:child_process';
import { SILO_SLUG_PREFIX } from './settings.ts';

const SILO_LABEL = 'br.com.argosmail.silo';
const PROJECT_PREFIX = `t-${SILO_SLUG_PREFIX}`;

function docker(...args: string[]): string[] {
  return execFileSync('docker', args, { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function removeE2eSilos(): void {
  const containers = docker(
    'ps',
    '-a',
    '--filter',
    `label=${SILO_LABEL}`,
    '--format',
    `{{.ID}} {{.Label "${SILO_LABEL}"}}`,
  )
    .map((line) => line.split(' '))
    .filter(([, project]) => project?.startsWith(PROJECT_PREFIX))
    .map(([id]) => id ?? '');
  if (containers.length > 0) docker('rm', '--force', '--volumes', ...containers);

  const networks = docker('network', 'ls', '--format', '{{.Name}}').filter((name) => name.startsWith(PROJECT_PREFIX));
  if (networks.length > 0) docker('network', 'rm', ...networks);

  const volumes = docker('volume', 'ls', '--format', '{{.Name}}').filter((name) => name.startsWith(PROJECT_PREFIX));
  if (volumes.length > 0) docker('volume', 'rm', ...volumes);
}
