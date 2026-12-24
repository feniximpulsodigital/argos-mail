/**
 * Política de licenças do Argos Mail (ADR-0008). Qualquer mudança aqui exige alterar o ADR.
 */

/** Licenças aceitas em qualquer dependência (SPDX). */
export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  '0BSD',
  'Unlicense',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'Python-2.0',
  'CC-BY-4.0',
]);

export interface BuildOnlyException {
  /** Nome exato do pacote ou padrão. */
  readonly package: RegExp;
  readonly license: string;
  readonly reason: string;
}

/**
 * Exceções nominais: só valem para dependências de **build** (fora do conjunto de produção).
 * Se o pacote aparecer entre as dependências de produção, a verificação falha.
 */
export const BUILD_ONLY_EXCEPTIONS: readonly BuildOnlyException[] = [
  {
    package: /^lightningcss(-[a-z0-9-]+)?$/,
    license: 'MPL-2.0',
    reason: 'transformador de CSS usado pelo Vite e pelo Tailwind v4 só no build (ADR-0008)',
  },
];

/**
 * Correções de declaração: pacotes cuja licença é permissiva, mas cujo `package.json` não usa SPDX.
 * Valem só para o nome e o texto exatos (uma versão nova com outra declaração volta a ser avaliada).
 * Não são exceções de licença: cada uma está registrada no ADR-0008 com a evidência.
 */
export const DECLARATION_FIXES: readonly { package: string; declared: string; spdx: string; evidence: string }[] = [
  {
    package: 'slick',
    declared: 'MIT (http://mootools.net/license.txt)',
    spdx: 'MIT',
    evidence: 'dependência do juice (mjml); o texto declarado é MIT com o link da licença do MooTools (MIT)',
  },
];

function declaredLicense(name: string, license: string): string {
  return DECLARATION_FIXES.find((fix) => fix.package === name && fix.declared === license)?.spdx ?? license;
}

/** Pacotes proibidos pelo nome, qualquer que seja a licença declarada. */
export const BANNED_PACKAGES: readonly { readonly package: RegExp; readonly reason: string }[] = [
  { package: /^sharp$/, reason: 'embute libvips (LGPL-3.0); o site usa imagens sem sharp (ADR-0008)' },
  { package: /^@img\/sharp-/, reason: 'binários do sharp/libvips (LGPL-3.0) (ADR-0008)' },
];

/** Pacotes do próprio monorepo, que não são dependências de terceiros. */
const OWN_PACKAGE = /^(@argos\/|argos-mail$)/;

// ---------------------------------------------------------------------------------------------
// Expressões SPDX (subconjunto: identificadores, AND, OR, WITH e parênteses)

type SpdxNode = { kind: 'license'; id: string } | { kind: 'and' | 'or'; left: SpdxNode; right: SpdxNode };

export class SpdxParseError extends Error {
  override readonly name = 'SpdxParseError';
}

function tokenize(expression: string): string[] {
  return expression
    .replace(/\(/g, ' ( ')
    .replace(/\)/g, ' ) ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function parseSpdx(expression: string): SpdxNode {
  const tokens = tokenize(expression);
  let position = 0;

  const peek = (): string | undefined => tokens[position];
  const next = (): string => {
    const token = tokens[position++];
    if (token === undefined) throw new SpdxParseError(`expressão incompleta: "${expression}"`);
    return token;
  };

  const parsePrimary = (): SpdxNode => {
    const token = next();
    if (token === '(') {
      const inner = parseOr();
      if (next() !== ')') throw new SpdxParseError(`parêntese sem fechamento: "${expression}"`);
      return inner;
    }
    if (['AND', 'OR', 'WITH', ')'].includes(token.toUpperCase())) {
      throw new SpdxParseError(`token inesperado "${token}" em "${expression}"`);
    }
    if (peek()?.toUpperCase() === 'WITH') {
      next();
      next(); // a exceção (ex.: LLVM-exception) não muda a natureza da licença base
    }
    return { kind: 'license', id: token };
  };

  const parseAnd = (): SpdxNode => {
    let left = parsePrimary();
    while (peek()?.toUpperCase() === 'AND') {
      next();
      left = { kind: 'and', left, right: parsePrimary() };
    }
    return left;
  };

  function parseOr(): SpdxNode {
    let left = parseAnd();
    while (peek()?.toUpperCase() === 'OR') {
      next();
      left = { kind: 'or', left, right: parseAnd() };
    }
    return left;
  }

  if (tokens.length === 0) throw new SpdxParseError('expressão vazia');
  const tree = parseOr();
  if (position !== tokens.length) throw new SpdxParseError(`sobrou texto em "${expression}"`);
  return tree;
}

/** A expressão é satisfeita se existe uma escolha (OR) em que todas as licenças (AND) são aceitas. */
export function satisfies(expression: string, accepted: (licenseId: string) => boolean): boolean {
  const evaluate = (node: SpdxNode): boolean => {
    switch (node.kind) {
      case 'license':
        return accepted(node.id);
      case 'and':
        return evaluate(node.left) && evaluate(node.right);
      case 'or':
        return evaluate(node.left) || evaluate(node.right);
    }
  };
  try {
    return evaluate(parseSpdx(expression));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Avaliação

/** Formato de `pnpm licenses list --json`: licença → pacotes. */
export type PnpmLicenseReport = Record<string, readonly { name: string; versions: readonly string[] }[]>;

export interface Violation {
  package: string;
  versions: readonly string[];
  license: string;
  scope: 'production' | 'build';
  reason: string;
}

export interface Evaluation {
  violations: Violation[];
  exceptionsUsed: { package: string; license: string; reason: string }[];
  checkedPackages: number;
}

function isAllowed(licenseId: string): boolean {
  return ALLOWED_LICENSES.has(licenseId);
}

/**
 * Avalia os relatórios do pnpm.
 * @param production dependências de produção (vão para as imagens): só a allowlist vale.
 * @param all todas as dependências: allowlist + exceções nominais de build.
 */
export function evaluate(production: PnpmLicenseReport, all: PnpmLicenseReport): Evaluation {
  const violations: Violation[] = [];
  const exceptionsUsed: Evaluation['exceptionsUsed'] = [];
  const productionNames = new Set<string>();
  let checkedPackages = 0;

  const banned = (name: string) => BANNED_PACKAGES.find((rule) => rule.package.test(name));

  for (const [license, packages] of Object.entries(production)) {
    for (const pkg of packages) {
      if (OWN_PACKAGE.test(pkg.name)) continue;
      productionNames.add(pkg.name);
      const ban = banned(pkg.name);
      if (ban) {
        violations.push({
          package: pkg.name,
          versions: pkg.versions,
          license,
          scope: 'production',
          reason: ban.reason,
        });
      } else if (!satisfies(declaredLicense(pkg.name, license), isAllowed)) {
        violations.push({
          package: pkg.name,
          versions: pkg.versions,
          license,
          scope: 'production',
          reason: 'licença fora da allowlist em dependência de produção',
        });
      }
    }
  }

  for (const [license, packages] of Object.entries(all)) {
    for (const pkg of packages) {
      if (OWN_PACKAGE.test(pkg.name)) continue;
      checkedPackages++;
      if (productionNames.has(pkg.name)) continue; // já avaliado com a regra mais estrita
      const ban = banned(pkg.name);
      if (ban) {
        violations.push({ package: pkg.name, versions: pkg.versions, license, scope: 'build', reason: ban.reason });
        continue;
      }
      if (satisfies(declaredLicense(pkg.name, license), isAllowed)) continue;
      const exception = BUILD_ONLY_EXCEPTIONS.find((rule) => rule.package.test(pkg.name) && rule.license === license);
      if (exception) {
        exceptionsUsed.push({ package: pkg.name, license, reason: exception.reason });
        continue;
      }
      violations.push({
        package: pkg.name,
        versions: pkg.versions,
        license,
        scope: 'build',
        reason: 'licença fora da allowlist e sem exceção nominal',
      });
    }
  }

  return { violations, exceptionsUsed, checkedPackages };
}
