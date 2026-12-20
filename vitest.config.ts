import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // each test file opens its own in-memory database (PGlite) and migrates it
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
