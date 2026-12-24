// Configuração compartilhada do Vitest.
// - Testes unitários: `*.test.ts(x)` (`vitest run`).
// - Testes de integração (PostgreSQL real via Testcontainers): `*.int.test.ts`
//   (`vitest run --mode integration`, script `test:integration`).
// - A condição "@argos/source" faz os pacotes internos resolverem para o código-fonte, sem build.
import { defineConfig } from 'vitest/config';

const SOURCE_CONDITION = '@argos/source';
// Condições padrão do Vite 6+ (não inclua "import" aqui: quebraria `require()` de pacotes CommonJS).
const CLIENT_CONDITIONS = ['module', 'browser', 'development|production'];
// Sem "module" no servidor: o Node não usa essa condição, e pacotes como o AWS SDK a apontam para um
// build ESM com imports sem extensão, que só funciona em bundler. Assim os testes resolvem como a produção.
const SERVER_CONDITIONS = ['node', 'development|production'];

/** @param {{ environment?: 'node' | 'jsdom' }} [options] */
export function argosVitestConfig(options = {}) {
  return defineConfig(({ mode }) => {
    const integration = mode === 'integration';
    return {
      resolve: { conditions: [SOURCE_CONDITION, ...CLIENT_CONDITIONS] },
      ssr: { resolve: { conditions: [SOURCE_CONDITION, ...SERVER_CONDITIONS] } },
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
