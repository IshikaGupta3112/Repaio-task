import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { Embedder } from '../llm/embeddings.js';
import {
  getDocumentFile,
  markDocumentProcessing,
  replaceChunksAndMarkReady,
} from '../modules/documents/documents.repo.js';
import type { DocumentJobData } from '../queue/document-queue.js';
import { chunkPages } from './chunk-text.js';
import { extractText } from './extract-text.js';

export type ProcessResult = { status: 'ready'; chunkCount: number } | { status: 'skipped'; reason: string };

const STALE = 'Document was deleted or re-indexed since this job was queued';

// The full pipeline for one document version: extract → chunk → embed → save.
// Safe to run more than once for the same job: saving replaces chunks in a single transaction.
export async function processDocument(
  job: DocumentJobData,
  embed: Embedder,
  log: Logger,
): Promise<ProcessResult> {
  const { documentId, version } = job;

  // 1. Claim the document (status → processing). Stale or deleted → nothing to do.
  const document = await markDocumentProcessing(documentId, version);
  if (!document) return { status: 'skipped', reason: STALE };

  const file = await getDocumentFile(documentId);
  if (!file) return { status: 'skipped', reason: STALE };

  // 2. Extract text and split it into chunks.
  const pages = await extractText(file, document.mimeType);
  const chunks = chunkPages(pages);
  if (chunks.length === 0) {
    // Retrying won't help: e.g. a scanned PDF that contains only images.
    throw new UnrecoverableError('No text could be extracted from this file (is it a scanned PDF?)');
  }
  log.info({ pages: pages.length, chunks: chunks.length }, 'Extracted and chunked document');

  // 3. Embed every chunk.
  const embeddings = await embed(chunks.map((chunk) => chunk.content));

  // 4. Save chunks + mark ready, atomically.
  const saved = await replaceChunksAndMarkReady(
    { id: documentId, orgId: document.orgId, knowledgeBaseId: document.knowledgeBaseId, version },
    chunks.map((chunk, i) => ({ ...chunk, embedding: embeddings[i]! })),
  );
  if (!saved) return { status: 'skipped', reason: STALE };

  return { status: 'ready', chunkCount: chunks.length };
}
