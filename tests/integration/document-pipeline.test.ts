import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { handleDocumentJob } from '../../src/ingestion/document-job.js';
import { redis } from '../../src/lib/redis.js';
import { getDocument, requeueDocument, saveDocumentFile } from '../../src/modules/documents/documents.repo.js';
import type { SupportedMimeType } from '../../src/modules/documents/file-type.js';
import { createKnowledgeBase } from '../../src/modules/knowledge-bases/knowledge-bases.repo.js';
import { createOrganizationWithKey } from '../../src/modules/organizations/organizations.repo.js';
import { countChunks, failingEmbedder, fakeEmbedder, fakeJob, resetDatabase } from './helpers.js';

const FAQ = Array.from({ length: 60 }, (_, i) => `Question ${i}: how do refunds work? Answer: within 5 days.`).join(
  '\n\n',
);

async function createDocument(data: Buffer, mimeType: SupportedMimeType = 'text/plain') {
  const { organization } = await createOrganizationWithKey({ name: 'Acme', slug: 'acme' });
  const kb = await createKnowledgeBase(organization.id, { name: 'Help center' });
  const result = await saveDocumentFile({
    orgId: organization.id,
    knowledgeBaseId: kb.id,
    filename: mimeType === 'text/plain' ? 'faq.txt' : 'guide.pdf',
    mimeType,
    contentHash: createHash('sha256').update(data).digest('hex'),
    data,
  });
  if (result.outcome !== 'created') throw new Error(`Document not created: ${result.outcome}`);
  return result.document;
}

const jobFor = (doc: { id: string; orgId: string; version: number }) => ({
  documentId: doc.id,
  orgId: doc.orgId,
  version: doc.version,
});

beforeEach(resetDatabase);
afterAll(async () => {
  await pool.end();
  await redis.quit();
});

describe('document processing pipeline', () => {
  it('turns a TXT file into chunks and marks it ready', async () => {
    const doc = await createDocument(Buffer.from(FAQ));

    const result = await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);

    expect(result.status).toBe('ready');
    const saved = await getDocument(doc.orgId, doc.id);
    expect(saved).toMatchObject({ status: 'ready', error: null });
    expect(saved!.chunkCount).toBeGreaterThan(1);
    expect(await countChunks(doc.id)).toBe(saved!.chunkCount);
  });

  it('keeps PDF page numbers on chunks', async () => {
    const doc = await createDocument(readFileSync('tests/fixtures/two-pages.pdf'), 'application/pdf');

    await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);

    const { rows } = await pool.query(
      'SELECT page_number FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index',
      [doc.id],
    );
    expect(rows.map((r) => r.page_number)).toEqual([1, 2]);
  });

  it('retries after a temporary failure without creating duplicate chunks', async () => {
    const doc = await createDocument(Buffer.from(FAQ));

    await expect(handleDocumentJob(fakeJob(jobFor(doc), 0), failingEmbedder)).rejects.toThrow('network down');
    expect(await getDocument(doc.orgId, doc.id)).toMatchObject({
      status: 'pending',
      error: 'Attempt 1 of 3 failed: network down',
    });

    await handleDocumentJob(fakeJob(jobFor(doc), 1), fakeEmbedder);
    const saved = await getDocument(doc.orgId, doc.id);
    expect(saved!.status).toBe('ready');
    expect(await countChunks(doc.id)).toBe(saved!.chunkCount);
  });

  it('marks the document failed when the last attempt fails', async () => {
    const doc = await createDocument(Buffer.from(FAQ));

    await expect(handleDocumentJob(fakeJob(jobFor(doc), 2), failingEmbedder)).rejects.toThrow();
    expect(await getDocument(doc.orgId, doc.id)).toMatchObject({ status: 'failed', error: 'network down' });
  });

  it('fails immediately (no retries) when the file has no text', async () => {
    const doc = await createDocument(Buffer.from('   \n\n   '));

    await expect(handleDocumentJob(fakeJob(jobFor(doc), 0), fakeEmbedder)).rejects.toThrow(/No text/);
    expect((await getDocument(doc.orgId, doc.id))!.status).toBe('failed');
  });

  it('re-indexing replaces chunks instead of adding more', async () => {
    const doc = await createDocument(Buffer.from(FAQ));
    await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);
    const firstCount = await countChunks(doc.id);

    const requeued = await requeueDocument(doc.orgId, doc.id);
    expect(requeued).toMatchObject({ status: 'pending', version: 2 });
    await handleDocumentJob(fakeJob(jobFor(requeued!)), fakeEmbedder);

    expect(await countChunks(doc.id)).toBe(firstCount);
  });

  it('a replaced file swaps the old chunks for the new content', async () => {
    const doc = await createDocument(Buffer.from('Returns are accepted within 45 days.'));
    await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);

    const data = Buffer.from('Returns are accepted within 60 days.');
    const result = await saveDocumentFile({
      orgId: doc.orgId,
      knowledgeBaseId: doc.knowledgeBaseId,
      filename: doc.filename,
      mimeType: 'text/plain',
      contentHash: createHash('sha256').update(data).digest('hex'),
      data,
      replace: true,
    });
    expect(result).toMatchObject({ outcome: 'replaced', document: { id: doc.id, version: 2, status: 'pending' } });

    // Until the new version is processed, the old chunks still answer.
    const chunkText = async () =>
      (await pool.query('SELECT content FROM document_chunks WHERE document_id = $1', [doc.id])).rows.map((r) => r.content);
    expect(await chunkText()).toEqual(['Returns are accepted within 45 days.']);

    await handleDocumentJob(fakeJob({ ...jobFor(doc), version: 2 }), fakeEmbedder);
    expect(await chunkText()).toEqual(['Returns are accepted within 60 days.']);
  });

  it('ignores a stale job for an old version', async () => {
    const doc = await createDocument(Buffer.from(FAQ));
    await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);
    await requeueDocument(doc.orgId, doc.id); // now version 2, pending

    const result = await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder); // version 1 job

    expect(result.status).toBe('skipped');
    expect(await getDocument(doc.orgId, doc.id)).toMatchObject({ status: 'pending', version: 2 });
  });

  it('does nothing for a document deleted before its job ran', async () => {
    const doc = await createDocument(Buffer.from(FAQ));
    await pool.query('DELETE FROM documents WHERE id = $1', [doc.id]);

    const result = await handleDocumentJob(fakeJob(jobFor(doc)), fakeEmbedder);
    expect(result.status).toBe('skipped');
  });
});
