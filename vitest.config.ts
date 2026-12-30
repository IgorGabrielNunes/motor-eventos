import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

// O Vite escolheria graphql/index.mjs, e o Node usa index.js: duas instancias, com `instanceof` diferente de producao.
const alias = [{ find: /^graphql$/, replacement: createRequire(import.meta.url).resolve('graphql') }];

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', alias, include: ['test/unit/**/*.test.ts'], environment: 'node' } },
      {
        test: {
          name: 'integration',
          alias,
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
