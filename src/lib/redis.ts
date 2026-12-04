import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

function createConnection(maxRetriesPerRequest: number | null): Redis {
  const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest });
  connection.on('error', (err) => logger.error({ err }, 'Redis connection error'));
  return connection;
}

// For BullMQ workers: keep waiting while Redis reconnects (BullMQ requires null here).
export function createWorkerRedisConnection(): Redis {
  return createConnection(null);
}

// Shared connection for the API (health check, adding jobs). Gives up after a couple of
// retries so a Redis outage fails the request quickly instead of hanging it.
export const redis = createConnection(2);
