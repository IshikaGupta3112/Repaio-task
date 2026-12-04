import type pg from 'pg';
import { pool, withTransaction } from '../../db/pool.js';
import type { SupportedMimeType } from './file-type.js';

export type DocumentStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface DocumentRecord {
  id: string;
  orgId: string;
  knowledgeBaseId: string;
  filename: string;
  mimeType: SupportedMimeType;
  sizeBytes: number;
  contentHash: string;
  status: DocumentStatus;
  error: string | null;
  version: number;
  chunkCount: number;
  processedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChunkToSave {
  index: number;
  content: string;
  tokenCount: number;
  pageNumber: number | null;
  embedding: number[];
}

const DOC_COLUMNS = `
  id, org_id AS "orgId", knowledge_base_id AS "knowledgeBaseId", filename,
  mime_type AS "mimeType", size_bytes AS "sizeBytes", content_hash AS "contentHash",
  status, error, version, chunk_count AS "chunkCount", processed_at AS "processedAt",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

// ---------- Used by the API (always scoped to the calling org) ----------

// Saves the document row and its file bytes together. Returns null if this exact file
// (same content hash) is already in the knowledge base.
export async function createDocumentWithFile(input: {
  orgId: string;
  knowledgeBaseId: string;
  filename: string;
  mimeType: SupportedMimeType;
  contentHash: string;
  data: Buffer;
}): Promise<DocumentRecord | null> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<DocumentRecord>(
      `INSERT INTO documents (org_id, knowledge_base_id, filename, mime_type, size_bytes, content_hash)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (knowledge_base_id, content_hash) DO NOTHING
       RETURNING ${DOC_COLUMNS}`,
      [input.orgId, input.knowledgeBaseId, input.filename, input.mimeType, input.data.length, input.contentHash],
    );
    const document = rows[0];
    if (!document) return null;

    await client.query(`INSERT INTO document_files (document_id, data) VALUES ($1, $2)`, [document.id, input.data]);
    return document;
  });
}

export async function findDocumentByHash(
  orgId: string,
  knowledgeBaseId: string,
  contentHash: string,
): Promise<DocumentRecord | null> {
  const { rows } = await pool.query<DocumentRecord>(
    `SELECT ${DOC_COLUMNS} FROM documents
     WHERE org_id = $1 AND knowledge_base_id = $2 AND content_hash = $3`,
    [orgId, knowledgeBaseId, contentHash],
  );
  return rows[0] ?? null;
}

export async function listDocuments(orgId: string, knowledgeBaseId: string): Promise<DocumentRecord[]> {
  const { rows } = await pool.query<DocumentRecord>(
    `SELECT ${DOC_COLUMNS} FROM documents
     WHERE org_id = $1 AND knowledge_base_id = $2
     ORDER BY created_at DESC`,
    [orgId, knowledgeBaseId],
  );
  return rows;
}

export async function getDocument(orgId: string, documentId: string): Promise<DocumentRecord | null> {
  const { rows } = await pool.query<DocumentRecord>(
    `SELECT ${DOC_COLUMNS} FROM documents WHERE id = $1 AND org_id = $2`,
    [documentId, orgId],
  );
  return rows[0] ?? null;
}

// Deletes the document; its file and chunks go with it (ON DELETE CASCADE).
export async function deleteDocument(orgId: string, documentId: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM documents WHERE id = $1 AND org_id = $2`, [
    documentId,
    orgId,
  ]);
  return rowCount === 1;
}

// Prepares a document for re-indexing: back to 'pending' with a new version number.
// Only allowed when it isn't already queued or processing, so we never run two jobs at once.
export async function requeueDocument(orgId: string, documentId: string): Promise<DocumentRecord | null> {
  const { rows } = await pool.query<DocumentRecord>(
    `UPDATE documents SET status = 'pending', error = NULL, version = version + 1
     WHERE id = $1 AND org_id = $2 AND status IN ('ready', 'failed')
     RETURNING ${DOC_COLUMNS}`,
    [documentId, orgId],
  );
  return rows[0] ?? null;
}

export async function listChunks(orgId: string, documentId: string, limit: number, offset: number) {
  const { rows } = await pool.query<{
    id: string;
    chunkIndex: number;
    pageNumber: number | null;
    tokenCount: number;
    content: string;
  }>(
    `SELECT id, chunk_index AS "chunkIndex", page_number AS "pageNumber",
            token_count AS "tokenCount", content
     FROM document_chunks
     WHERE org_id = $1 AND document_id = $2
     ORDER BY chunk_index
     LIMIT $3 OFFSET $4`,
    [orgId, documentId, limit, offset],
  );
  return rows;
}

// ---------- Used by the background worker ----------
// Every update below includes `version = $2`, so a job for an old version (superseded by a
// re-index) or a deleted document simply matches no rows and changes nothing.

// Claims the document for this job. Returns null if the job is stale or the document is gone.
export async function markDocumentProcessing(documentId: string, version: number) {
  const { rows } = await pool.query<{ orgId: string; knowledgeBaseId: string; mimeType: SupportedMimeType }>(
    `UPDATE documents SET status = 'processing', error = NULL
     WHERE id = $1 AND version = $2 AND status IN ('pending', 'processing')
     RETURNING org_id AS "orgId", knowledge_base_id AS "knowledgeBaseId", mime_type AS "mimeType"`,
    [documentId, version],
  );
  return rows[0] ?? null;
}

export async function getDocumentFile(documentId: string): Promise<Buffer | null> {
  const { rows } = await pool.query<{ data: Buffer }>(
    `SELECT data FROM document_files WHERE document_id = $1`,
    [documentId],
  );
  return rows[0]?.data ?? null;
}

export async function markDocumentRetrying(documentId: string, version: number, error: string) {
  await pool.query(
    `UPDATE documents SET status = 'pending', error = $3 WHERE id = $1 AND version = $2`,
    [documentId, version, error],
  );
}

export async function markDocumentFailed(documentId: string, version: number, error: string) {
  await pool.query(
    `UPDATE documents SET status = 'failed', error = $3 WHERE id = $1 AND version = $2`,
    [documentId, version, error],
  );
}

const INSERT_BATCH_SIZE = 200;

// Replaces all chunks of a document and marks it ready, in ONE transaction.
// Because old chunks are deleted first, retries and re-indexes never leave duplicates.
// Returns false (and saves nothing) if the document was deleted or re-indexed meanwhile.
export async function replaceChunksAndMarkReady(
  document: { id: string; orgId: string; knowledgeBaseId: string; version: number },
  chunks: ChunkToSave[],
): Promise<boolean> {
  return withTransaction(async (client) => {
    // Lock the document row so a concurrent delete/re-index waits for us (or we see it first).
    const { rowCount } = await client.query(
      `SELECT 1 FROM documents WHERE id = $1 AND version = $2 FOR UPDATE`,
      [document.id, document.version],
    );
    if (rowCount === 0) return false;

    await client.query(`DELETE FROM document_chunks WHERE document_id = $1`, [document.id]);

    for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
      await insertChunkBatch(client, document, chunks.slice(i, i + INSERT_BATCH_SIZE));
    }

    await client.query(
      `UPDATE documents SET status = 'ready', error = NULL, chunk_count = $2, processed_at = now()
       WHERE id = $1`,
      [document.id, chunks.length],
    );
    return true;
  });
}

// Inserts many chunks in one query: each column is sent as an array, and unnest()
// turns those parallel arrays back into rows.
async function insertChunkBatch(
  client: pg.PoolClient,
  document: { id: string; orgId: string; knowledgeBaseId: string },
  chunks: ChunkToSave[],
) {
  await client.query(
    `INSERT INTO document_chunks
       (org_id, knowledge_base_id, document_id, chunk_index, content, token_count, page_number, embedding)
     SELECT $1, $2, $3, c.chunk_index, c.content, c.token_count, c.page_number, c.embedding::vector
     FROM unnest($4::int[], $5::text[], $6::int[], $7::int[], $8::text[])
       AS c(chunk_index, content, token_count, page_number, embedding)`,
    [
      document.orgId,
      document.knowledgeBaseId,
      document.id,
      chunks.map((c) => c.index),
      chunks.map((c) => c.content),
      chunks.map((c) => c.tokenCount),
      chunks.map((c) => c.pageNumber),
      // pgvector accepts vectors as text like "[0.1,0.2,...]", which is exactly JSON.
      chunks.map((c) => JSON.stringify(c.embedding)),
    ],
  );
}
