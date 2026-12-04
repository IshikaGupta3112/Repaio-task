import { Queue } from 'bullmq';
import { env } from '../config/env.js';
import { redis } from '../lib/redis.js';

export const DOCUMENT_QUEUE_NAME = 'document-processing';

// Namespaces Redis keys per environment, so test jobs never reach a dev worker (and vice versa).
export const QUEUE_PREFIX = `bull-${env.NODE_ENV}`;

export interface DocumentJobData {
  documentId: string;
  orgId: string;
  version: number;
}

// One job id per document version. BullMQ ignores an add() whose id already exists,
// so the same version can never be queued twice; a re-index bumps the version for a fresh id.
export function documentJobId(documentId: string, version: number): string {
  return `${documentId}-v${version}`;
}

let queue: Queue<DocumentJobData> | undefined;

// Created on first use so importing this file (e.g. for types) doesn't open a connection.
function getDocumentQueue(): Queue<DocumentJobData> {
  queue ??= new Queue<DocumentJobData>(DOCUMENT_QUEUE_NAME, {
    connection: redis,
    prefix: QUEUE_PREFIX,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 }, // retry after 5s, then 10s
      removeOnComplete: { age: 24 * 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
  return queue;
}

export async function enqueueDocumentProcessing(data: DocumentJobData): Promise<void> {
  await getDocumentQueue().add('process-document', data, {
    jobId: documentJobId(data.documentId, data.version),
  });
}

export async function closeDocumentQueue(): Promise<void> {
  await queue?.close();
}
