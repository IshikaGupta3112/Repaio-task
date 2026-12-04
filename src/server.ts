import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { logger } from './lib/logger.js';
import { redis } from './lib/redis.js';
import { closeDocumentQueue } from './queue/document-queue.js';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`API listening on http://localhost:${env.PORT}`);
});

// Graceful shutdown: stop taking new requests, then close the queue, DB and Redis connections.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return; // a second Ctrl+C shouldn't close connections twice
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  server.close();
  await closeDocumentQueue();
  await Promise.allSettled([pool.end(), redis.quit()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
