import { defineConfig } from 'vitest/config';
import { TEST_ENV } from './tests/integration/test-env.js';

export default defineConfig({
  test: {
    projects: [
      {
        // Pure logic, no database or Redis needed.
        test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          globalSetup: ['tests/integration/global-setup.ts'],
          fileParallelism: false, // test files share one database
          env: TEST_ENV,
        },
      },
    ],
  },
});
