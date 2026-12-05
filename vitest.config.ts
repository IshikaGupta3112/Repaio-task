import { defineConfig } from 'vitest/config';
import { TEST_ENV } from './tests/integration/test-env.js';

export default defineConfig({
  test: {
    projects: [
      {
        // No database or Redis needed, but the shared config still requires the variables to be set.
        test: { name: 'unit', include: ['tests/unit/**/*.test.ts'], env: TEST_ENV },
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
