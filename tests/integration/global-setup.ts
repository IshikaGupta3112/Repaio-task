import { Redis } from 'ioredis';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { TEST_ENV } from './test-env.js';

// Runs once before the integration tests: creates the test database if needed and migrates it.
export default async function setup() {
  const testUrl = new URL(TEST_ENV.DATABASE_URL);
  const databaseName = testUrl.pathname.slice(1);

  // Connect to the default "postgres" database to create the test database.
  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
  if (rowCount === 0) await admin.query(`CREATE DATABASE "${databaseName}"`);
  await admin.end();

  await runner({
    databaseUrl: testUrl.toString(),
    dir: 'migrations',
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {},
  });

  // Clear jobs queued by previous test runs (test jobs use the "bull-test" key prefix).
  const redis = new Redis(TEST_ENV.REDIS_URL);
  const keys = await redis.keys('bull-test:*');
  if (keys.length > 0) await redis.del(...keys);
  await redis.quit();
}
