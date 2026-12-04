import { UnrecoverableError, type Job } from 'bullmq';
import OpenAI from 'openai';
import { logger } from '../lib/logger.js';
import type { Embedder } from '../llm/embeddings.js';
import { markDocumentFailed, markDocumentRetrying } from '../modules/documents/documents.repo.js';
import type { DocumentJobData } from '../queue/document-queue.js';
import { processDocument, type ProcessResult } from './process-document.js';

// Errors where trying again can't succeed. Network blips, timeouts, 429s and 5xxs are retried.
function isPermanentError(err: unknown): boolean {
  if (err instanceof UnrecoverableError) return true;
  // OpenAI 4xx (bad key, bad request), except "timeout" (408) and "rate limited" (429).
  return (
    err instanceof OpenAI.APIError &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 408 &&
    err.status !== 429
  );
}

// What the BullMQ worker runs for each job. Keeps the document's status in sync with the
// job: "pending" + error while it will be retried, "failed" once retries are used up.
export async function handleDocumentJob(job: Job<DocumentJobData>, embed: Embedder): Promise<ProcessResult> {
  const { documentId, version } = job.data;
  const maxAttempts = job.opts.attempts ?? 1;
  const attempt = job.attemptsMade + 1; // attemptsMade = attempts that already failed
  const log = logger.child({ jobId: job.id, documentId, version, attempt });

  try {
    const result = await processDocument(job.data, embed, log);
    log.info(result, 'Document job finished');
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const permanent = isPermanentError(err);

    if (permanent || attempt >= maxAttempts) {
      await markDocumentFailed(documentId, version, message);
      log.error({ err }, 'Document processing failed permanently');
    } else {
      await markDocumentRetrying(documentId, version, `Attempt ${attempt} of ${maxAttempts} failed: ${message}`);
      log.warn({ err }, 'Document processing failed; will retry');
    }

    // UnrecoverableError tells BullMQ to stop retrying this job.
    if (permanent && !(err instanceof UnrecoverableError)) throw new UnrecoverableError(message);
    throw err;
  }
}
