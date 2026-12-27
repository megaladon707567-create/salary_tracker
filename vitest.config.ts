import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['tests/unit/*.test.ts', 'tests/db/*.test.ts'], hookTimeout: 60_000, testTimeout: 20_000 },
});
