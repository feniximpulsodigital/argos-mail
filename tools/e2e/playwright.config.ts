import { defineConfig, devices } from '@playwright/test';
import { FAKE_ASAAS_URL, MASTER_URL, SITE_URL } from './src/settings.ts';

export default defineConfig({
  testDir: 'tests',
  globalTeardown: './src/teardown.ts',
  // Um fluxo de ponta a ponta sobe containers de verdade: nada de paralelismo nem de nova tentativa.
  workers: 1,
  retries: 0,
  timeout: 5 * 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: MASTER_URL,
    locale: 'pt-BR',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node src/start-fake-asaas.ts',
      url: `${FAKE_ASAAS_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: 'node src/start-master.ts',
      url: `${MASTER_URL}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: 'node src/start-site.ts',
      url: SITE_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});
