import { createHash } from 'node:crypto';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { enqueueDocumentProcessing } from '../../queue/document-queue.js';
import { getKnowledgeBase } from '../knowledge-bases/knowledge-bases.repo.js';
import {
  getDocument,
  markDocumentFailed,
  requeueDocument,
  saveDocumentFile,
  type DocumentRecord,
} from './documents.repo.js';
import { detectMimeType } from './file-type.js';

// Saves an uploaded file and queues it for background processing.
// Returns right away with status "pending"; the worker does the slow work.
// A file with the same name as an existing document is refused unless `replace` is set,
// in which case it becomes the new version of that document.
export async function uploadDocument(
  orgId: string,
  knowledgeBaseId: string,
  file: Express.Multer.File | undefined,
  { replace = false } = {},
): Promise<DocumentRecord> {
  if (!file) throw new AppError(400, 'FILE_REQUIRED', 'Attach a PDF or TXT file in the "file" form field');
  if (file.size === 0) throw new AppError(400, 'EMPTY_FILE', 'The uploaded file is empty');

  const mimeType = detectMimeType(file.originalname, file.buffer);
  if (!mimeType) throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'Only PDF and TXT files are supported');

  if (!(await getKnowledgeBase(orgId, knowledgeBaseId))) {
    throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
  }

  const contentHash = createHash('sha256').update(file.buffer).digest('hex');
  const result = await saveDocumentFile({
    orgId,
    knowledgeBaseId,
    filename: file.originalname,
    mimeType,
    contentHash,
    data: file.buffer,
    replace,
  });

  if (result.outcome === 'duplicate_content') {
    throw new AppError(
      409,
      'DUPLICATE_DOCUMENT',
      `This file is already in the knowledge base as document ${result.existingId}`,
    );
  }
  if (result.outcome === 'name_taken') {
    throw new AppError(
      409,
      'DOCUMENT_NAME_EXISTS',
      `A document named "${file.originalname}" already exists (${result.existingId}); upload with replace=true to replace it`,
    );
  }

  await enqueueOrMarkFailed(result.document);
  return result.document;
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
