import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'xiaoman-delivery',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
  },
});
