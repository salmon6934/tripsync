import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.integration.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    // Integration tests share a live Postgres database and Redis instance.
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
