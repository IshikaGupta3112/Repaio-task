import { Worker } from 'bullmq';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { handleDocumentJob } from './ingestion/document-job.js';
import { embedTexts } from './llm/embeddings.js';
import { logger } from './lib/logger.js';
import { createWorkerRedisConnection, redis } from './lib/redis.js';
import { DOCUMENT_QUEUE_NAME, QUEUE_PREFIX, type DocumentJobData } from './queue/document-queue.js';

// Separate process from the API: picks document jobs off the Redis queue and processes them.
const worker = new Worker<DocumentJobData>(DOCUMENT_QUEUE_NAME, (job) => handleDocumentJob(job, embedTexts), {
  connection: createWorkerRedisConnection(),
  prefix: QUEUE_PREFIX,
  concurrency: env.WORKER_CONCURRENCY,
});

worker.on('ready', () => logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'Document worker ready'));
worker.on('error', (err) => logger.error({ err }, 'Worker error'));

// Graceful shutdown: let in-progress jobs finish, then close connections.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return; // a second Ctrl+C shouldn't close connections twice
  shuttingDown = true;
  logger.info({ signal }, 'Worker shutting down');
  await worker.close();
  await Promise.allSettled([pool.end(), redis.quit()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
