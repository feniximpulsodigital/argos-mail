// Configuração compartilhada do Vitest.
// - Testes unitários: `*.test.ts(x)` (`vitest run`).
// - Testes de integração (PostgreSQL real via Testcontainers): `*.int.test.ts`
//   (`vitest run --mode integration`, script `test:integration`).
// - A condição "@argos/source" faz os pacotes internos resolverem para o código-fonte, sem build.
import { defineConfig } from 'vitest/config';

const SOURCE_CONDITION = '@argos/source';

/** @param {{ environment?: 'node' | 'jsdom' }} [options] */
export function argosVitestConfig(options = {}) {
  return defineConfig(({ mode }) => {
    const integration = mode === 'integration';
    return {
      resolve: { conditions: [SOURCE_CONDITION, 'import', 'module', 'browser', 'default'] },
      ssr: { resolve: { conditions: [SOURCE_CONDITION, 'import', 'module', 'node', 'default'] } },
      test: {
        environment: options.environment ?? 'node',
        include: integration ? ['src/**/*.int.test.ts'] : ['src/**/*.test.{ts,tsx}'],
        exclude: integration ? [] : ['src/**/*.int.test.ts'],
        passWithNoTests: integration,
        testTimeout: integration ? 120_000 : 10_000,
        hookTimeout: integration ? 180_000 : 10_000,
      },
    };
  });
}
