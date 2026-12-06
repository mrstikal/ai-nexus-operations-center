import path from 'node:path';
import { defineConfig } from 'vitest/config';

const tourAlias = {
  '@tour': path.resolve(import.meta.dirname, 'apps/web/src/features/tour'),
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: tourAlias },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.ts'],
          testTimeout: 30000,
          hookTimeout: 30000,
        },
      },
      {
        resolve: { alias: tourAlias },
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          testTimeout: 120000,
          hookTimeout: 120000,
          fileParallelism: false,
        },
      },
    ],
  },
});
