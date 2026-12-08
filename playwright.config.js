import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';

if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/fixtures/global-setup.js',
  globalTeardown: './e2e/fixtures/global-teardown.js',
  timeout: 30000,
  expect: {
    timeout: 5000
  },
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: path.resolve(process.env.DANIELA_E2E_OUTPUT_DIR || 'test-results/recovery/manual', 'html-report') }],
    ['./scripts/exec/e2e-reporter.cjs']
  ],
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ]
});
