// Environment for integration tests: real Postgres + Redis from docker-compose, separate test database.
export const TEST_ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://support:support@localhost:5433/support_agent_test',
  REDIS_URL: 'redis://localhost:6380',
  ADMIN_API_KEY: 'test-admin-key-0123456789abcdef',
  OPENAI_API_KEY: 'sk-test-not-used',
};
