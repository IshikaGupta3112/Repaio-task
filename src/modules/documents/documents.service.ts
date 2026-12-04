import { createHash } from 'node:crypto';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { enqueueDocumentProcessing } from '../../queue/document-queue.js';
import { getKnowledgeBase } from '../knowledge-bases/knowledge-bases.repo.js';
import {
  createDocumentWithFile,
  findDocumentByHash,
  getDocument,
  markDocumentFailed,
  requeueDocument,
  type DocumentRecord,
} from './documents.repo.js';
import { detectMimeType } from './file-type.js';

// Saves an uploaded file and queues it for background processing.
// Returns right away with status "pending"; the worker does the slow work.
export async function uploadDocument(
  orgId: string,
  knowledgeBaseId: string,
  file: Express.Multer.File | undefined,
): Promise<DocumentRecord> {
  if (!file) throw new AppError(400, 'FILE_REQUIRED', 'Attach a PDF or TXT file in the "file" form field');
  if (file.size === 0) throw new AppError(400, 'EMPTY_FILE', 'The uploaded file is empty');

  const mimeType = detectMimeType(file.originalname, file.buffer);
  if (!mimeType) throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'Only PDF and TXT files are supported');

  if (!(await getKnowledgeBase(orgId, knowledgeBaseId))) {
    throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
  }

  const contentHash = createHash('sha256').update(file.buffer).digest('hex');
  const document = await createDocumentWithFile({
    orgId,
    knowledgeBaseId,
    filename: file.originalname,
    mimeType,
    contentHash,
    data: file.buffer,
  });

  if (!document) {
    const existing = await findDocumentByHash(orgId, knowledgeBaseId, contentHash);
    throw new AppError(
      409,
      'DUPLICATE_DOCUMENT',
      `This file is already in the knowledge base as document ${existing?.id ?? 'unknown'}`,
    );
  }

  await enqueueOrMarkFailed(document);
  return document;
}

// Re-processes a document (after a failure, or to rebuild its chunks).
export async function reindexDocument(orgId: string, documentId: string): Promise<DocumentRecord> {
  const document = await requeueDocument(orgId, documentId);
  if (!document) {
    const existing = await getDocument(orgId, documentId);
    if (!existing) throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
    throw new AppError(409, 'DOCUMENT_BUSY', `Document is already ${existing.status}; wait for it to finish`);
  }

  await enqueueOrMarkFailed(document);
  return document;
}

// If Redis is down the document is saved but can't be queued. Mark it failed (instead of
// leaving it "pending" forever) so the client can retry with the reindex endpoint.
async function enqueueOrMarkFailed(document: DocumentRecord): Promise<void> {
  try {
    await enqueueDocumentProcessing({
      documentId: document.id,
      orgId: document.orgId,
      version: document.version,
    });
  } catch (err) {
    logger.error({ err, documentId: document.id }, 'Failed to queue document');
    await markDocumentFailed(document.id, document.version, 'Could not queue for processing; reindex to retry');
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Document saved but could not be queued; retry with /reindex');
  }
}
