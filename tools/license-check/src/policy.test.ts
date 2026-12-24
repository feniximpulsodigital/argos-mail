import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluate, parseSpdx, satisfies, type PnpmLicenseReport } from './policy.ts';

const allowMit = (id: string) => id === 'MIT';

describe('expressões SPDX', () => {
  it('avalia OR, AND, WITH e parênteses', () => {
    expect(satisfies('MIT', allowMit)).toBe(true);
    expect(satisfies('(MIT OR GPL-3.0-only)', allowMit)).toBe(true);
    expect(satisfies('MIT AND GPL-3.0-only', allowMit)).toBe(false);
    expect(satisfies('(GPL-2.0-only OR MIT) AND MIT', allowMit)).toBe(true);
    expect(satisfies('GPL-2.0-only WITH Classpath-exception-2.0', allowMit)).toBe(false);
    expect(satisfies('MIT WITH Some-exception', allowMit)).toBe(true);
  });

  it('trata expressões inválidas ou desconhecidas como não aceitas', () => {
    expect(() => parseSpdx('MIT OR')).toThrow();
    expect(satisfies('SEE LICENSE IN LICENSE.md', allowMit)).toBe(false);
    expect(satisfies('Unknown', allowMit)).toBe(false);
    expect(satisfies('', allowMit)).toBe(false);
  });
});

describe('política de licenças', () => {
  const pkg = (name: string) => ({ name, versions: ['1.0.0'] });

  it('aceita licenças da allowlist', () => {
    const report: PnpmLicenseReport = {
      MIT: [pkg('a')],
      'Apache-2.0': [pkg('b')],
      'BlueOak-1.0.0': [pkg('c')],
      'CC-BY-4.0': [pkg('caniuse-lite')],
    };
    expect(evaluate(report, report).violations).toEqual([]);
  });

  it.each(['GPL-3.0-only', 'LGPL-3.0-or-later', 'AGPL-3.0-only', 'SSPL-1.0', 'BUSL-1.1', 'Elastic-2.0', 'UNKNOWN'])(
    'reprova %s em produção e em build',
    (license) => {
      const report: PnpmLicenseReport = { [license]: [pkg('proibido')] };
      expect(evaluate(report, report).violations.map((v) => v.scope)).toEqual(['production']);
      expect(evaluate({}, report).violations.map((v) => v.scope)).toEqual(['build']);
    },
  );

  it('aceita MPL-2.0 do lightningcss só em build', () => {
    const all: PnpmLicenseReport = { 'MPL-2.0': [pkg('lightningcss'), pkg('lightningcss-linux-x64-gnu')] };
    const build = evaluate({}, all);
    expect(build.violations).toEqual([]);
    expect(build.exceptionsUsed).toHaveLength(2);

    const inProduction = evaluate(all, all);
    expect(inProduction.violations.map((v) => v.package)).toEqual(['lightningcss', 'lightningcss-linux-x64-gnu']);
  });

  it('não estende a exceção a outros pacotes MPL-2.0', () => {
    const all: PnpmLicenseReport = { 'MPL-2.0': [pkg('outro-pacote-mpl')] };
    expect(evaluate({}, all).violations).toHaveLength(1);
  });

  it('proíbe sharp e os binários de libvips pelo nome', () => {
    const all: PnpmLicenseReport = {
      'Apache-2.0': [pkg('sharp')],
      'LGPL-3.0-or-later': [pkg('@img/sharp-libvips-linux-x64')],
    };
    expect(
      evaluate({}, all)
        .violations.map((v) => v.package)
        .sort(),
    ).toEqual(['@img/sharp-libvips-linux-x64', 'sharp']);
  });

  it('ignora os pacotes do próprio monorepo', () => {
    const report: PnpmLicenseReport = { UNLICENSED: [pkg('@argos/shared'), pkg('argos-mail')] };
    expect(evaluate(report, report).violations).toEqual([]);
  });
});

describe('linha de comando', () => {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const run = (production: string, all: string) =>
    execFileSync(process.execPath, [cli, '--production', fixture(production), '--all', fixture(all)], {
      encoding: 'utf8',
    });

  it('termina com sucesso quando tudo está de acordo', () => {
    expect(run('clean.json', 'clean.json')).toContain('✔');
  });

  it('falha (código 1) com um pacote GPL na fixture', () => {
    let error: unknown;
    try {
      run('clean.json', 'forbidden-all.json');
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ status: 1 });
    expect(String((error as { stdout?: unknown }).stdout)).toContain('pacote-copyleft@2.1.0 [GPL-3.0-only]');
  });
});

describe('correções de declaração', () => {
  it('aceita a declaração exata do slick como MIT, e só ela', () => {
    const report = (license: string) => ({ [license]: [{ name: 'slick', versions: ['1.12.2'] }] });
    const declared = 'MIT (http://mootools.net/license.txt)';
    expect(evaluate(report(declared), report(declared)).violations).toEqual([]);
    expect(evaluate(report('MIT (outro texto)'), report('MIT (outro texto)')).violations).toHaveLength(1);
  });
});
