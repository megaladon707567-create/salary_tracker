import { defineConfig } from '@playwright/test';

// Используется установленный Microsoft Edge, отдельный браузер не скачивается.
export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: '.data/e2e-results',
  workers: 3,
  fullyParallel: true,
  timeout: 30_000,
  globalSetup: './tests/e2e/setup.ts',
  use: { baseURL: 'http://localhost:4174', channel: 'msedge', locale: 'ru-RU', timezoneId: 'Asia/Tashkent' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1100, height: 800 } } },
    { name: 'mobile-360', use: { viewport: { width: 360, height: 740 } } },
  ],
});
