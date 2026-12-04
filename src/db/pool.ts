import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

// One shared pool of database connections, reused by every query in the app.
export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

pool.on('error', (err) => logger.error({ err }, 'Unexpected Postgres pool error'));

// Runs `fn` inside a transaction: everything it does is saved together, or nothing is.
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
