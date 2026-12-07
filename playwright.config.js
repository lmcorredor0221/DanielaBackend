import { defineConfig, devices } from '@playwright/test';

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
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'docs/reports/playwright-report' }]],
  use: {
    headless: true,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ]
});
