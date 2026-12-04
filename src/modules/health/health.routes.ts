import { Router } from 'express';
import { pool } from '../../db/pool.js';
import { redis } from '../../lib/redis.js';

export const healthRouter = Router();

// Confirms the API is up and can reach its dependencies (Postgres and Redis).
healthRouter.get('/health', async (_req, res) => {
  const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);

  const checks = {
    postgres: db.status === 'fulfilled' ? 'up' : 'down',
    redis: cache.status === 'fulfilled' ? 'up' : 'down',
  };
  const healthy = Object.values(checks).every((status) => status === 'up');

  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', checks });
});
