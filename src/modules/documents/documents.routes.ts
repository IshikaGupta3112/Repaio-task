import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import { getKnowledgeBase } from '../knowledge-bases/knowledge-bases.repo.js';
import { deleteDocument, getDocument, getDocumentFile, listChunks, listDocuments } from './documents.repo.js';
import { reindexDocument, uploadDocument } from './documents.service.js';

export const documentsRouter = Router();

// Keep the upload in memory (we store it in Postgres right after), with a size limit.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

const knowledgeBaseParams = z.object({ knowledgeBaseId: z.uuid() });
const documentParams = z.object({ documentId: z.uuid() });
const uploadQuery = z.object({ replace: z.stringbool().default(false) });
const chunksQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

// Upload a PDF/TXT. Responds 202 Accepted: processing continues in the background.
// ?replace=true replaces an existing document with the same filename.
documentsRouter.post(
  '/knowledge-bases/:knowledgeBaseId/documents',
  upload.single('file'),
  async (req, res) => {
    const { knowledgeBaseId } = knowledgeBaseParams.parse(req.params);
    const { replace } = uploadQuery.parse(req.query);
    const document = await uploadDocument(getOrg(req).id, knowledgeBaseId, req.file, { replace });
    res.status(202).json({ data: document });
  },
);

documentsRouter.get('/knowledge-bases/:knowledgeBaseId/documents', async (req, res) => {
  const { knowledgeBaseId } = knowledgeBaseParams.parse(req.params);
  const orgId = getOrg(req).id;
  if (!(await getKnowledgeBase(orgId, knowledgeBaseId))) {
    throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
  }
  res.json({ data: await listDocuments(orgId, knowledgeBaseId) });
});

// Check a document's processing status.
documentsRouter.get('/documents/:documentId', async (req, res) => {
  const { documentId } = documentParams.parse(req.params);
  const document = await getDocument(getOrg(req).id, documentId);
  if (!document) throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  res.json({ data: document });
});

documentsRouter.delete('/documents/:documentId', async (req, res) => {
  const { documentId } = documentParams.parse(req.params);
  if (!(await deleteDocument(getOrg(req).id, documentId))) {
    throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  }
  res.status(204).end();
});

// Re-process a document: retries a failed one, or rebuilds the chunks of a ready one.
documentsRouter.post('/documents/:documentId/reindex', async (req, res) => {
  const { documentId } = documentParams.parse(req.params);
  res.status(202).json({ data: await reindexDocument(getOrg(req).id, documentId) });
});

// Download the original uploaded file, e.g. to preview it in the console.
documentsRouter.get('/documents/:documentId/file', async (req, res) => {
  const { documentId } = documentParams.parse(req.params);
  // Check ownership first: getDocumentFile itself isn't scoped to the org.
  const document = await getDocument(getOrg(req).id, documentId);
  const data = document && (await getDocumentFile(document.id));
  if (!document || !data) throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');

  res.set({
    'Content-Type': document.mimeType === 'text/plain' ? 'text/plain; charset=utf-8' : document.mimeType,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(document.filename)}`,
    // Never let the browser guess another type (e.g. run a .txt that contains HTML as a page).
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.send(data);
});

// Inspect the stored chunks of a document (handy for debugging retrieval).
documentsRouter.get('/documents/:documentId/chunks', async (req, res) => {
  const { documentId } = documentParams.parse(req.params);
  const { limit, offset } = chunksQuery.parse(req.query);
  const orgId = getOrg(req).id;
  if (!(await getDocument(orgId, documentId))) {
    throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  }
  res.json({ data: await listChunks(orgId, documentId, limit, offset) });
});
