import { test as base, expect } from '@playwright/test';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const test = base.extend({
  browser: async ({ browser }, use) => {
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async options => {
      const context = await newContext(options);
      await context.route('**/*', async route => {
        let hostname = '';
        try {
          hostname = new URL(route.request().url()).hostname.toLowerCase();
        } catch {
          return route.abort('blockedbyclient');
        }
        if (LOOPBACK_HOSTS.has(hostname)) return route.continue();
        return route.abort('blockedbyclient');
      });
      return context;
    };
    await use(browser);
  }
});

export { expect };
