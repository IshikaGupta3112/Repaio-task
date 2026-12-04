import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import { EMBEDDING_DIMENSIONS } from '../../src/config/env.js';
import { pool } from '../../src/db/pool.js';
import type { Embedder } from '../../src/llm/embeddings.js';
import type { DocumentJobData } from '../../src/queue/document-queue.js';

// Removes all data between tests. Every table hangs off organizations, so CASCADE clears everything.
export async function resetDatabase() {
  await pool.query('TRUNCATE organizations CASCADE');
}

// Deterministic stand-in for OpenAI: a vector with a single 1 at a position derived from the text.
export const fakeEmbedder: Embedder = async (texts) =>
  texts.map((text) => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    vector[createHash('sha256').update(text).digest().readUInt16BE(0) % EMBEDDING_DIMENSIONS] = 1;
    return vector;
  });

export const failingEmbedder: Embedder = async () => {
  throw new Error('network down');
};

// The parts of a BullMQ Job that our handler reads.
export function fakeJob(data: DocumentJobData, attemptsMade = 0): Job<DocumentJobData> {
  return { id: 'test-job', data, opts: { attempts: 3 }, attemptsMade } as unknown as Job<DocumentJobData>;
}

export async function countChunks(documentId: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM document_chunks WHERE document_id = $1',
    [documentId],
  );
  return rows[0]!.count;
}
