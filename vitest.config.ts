import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'], environment: 'node' } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['test/integration/support/containers.ts'],
          testTimeout: 60_000,
          hookTimeout: 120_000,
          // Cada arquivo usa banco e vhost proprios; o limite existe pela CPU, nao por estado compartilhado.
          maxWorkers: 3,
        },
      },
    ],
  },
});
