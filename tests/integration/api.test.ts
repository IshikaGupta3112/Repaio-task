import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { redis } from '../../src/lib/redis.js';
import { closeDocumentQueue } from '../../src/queue/document-queue.js';
import { resetDatabase } from './helpers.js';

const app = createApp();
const ADMIN_KEY = process.env.ADMIN_API_KEY!;

async function createOrg(slug: string): Promise<string> {
  const res = await request(app)
    .post('/admin/organizations')
    .set('x-admin-key', ADMIN_KEY)
    .send({ name: slug.toUpperCase(), slug });
  expect(res.status).toBe(201);
  return res.body.data.apiKey.key;
}

async function createKnowledgeBase(apiKey: string, name = 'Help center'): Promise<string> {
  const res = await request(app).post('/v1/knowledge-bases').set('x-api-key', apiKey).send({ name });
  expect(res.status).toBe(201);
  return res.body.data.id;
}

function upload(apiKey: string, knowledgeBaseId: string, content: string | Buffer, filename = 'faq.txt') {
  return request(app)
    .post(`/v1/knowledge-bases/${knowledgeBaseId}/documents`)
    .set('x-api-key', apiKey)
    .attach('file', Buffer.from(content), filename);
}

beforeEach(resetDatabase);
afterAll(async () => {
  await closeDocumentQueue();
  await pool.end();
  await redis.quit();
});

describe('authentication', () => {
  it('rejects admin routes without the admin key', async () => {
    const res = await request(app).post('/admin/organizations').send({ name: 'X', slug: 'x-co' });
    expect(res.status).toBe(401);
  });

  it('rejects tenant routes without an API key or with a wrong one', async () => {
    expect((await request(app).get('/v1/knowledge-bases')).body.error.code).toBe('MISSING_API_KEY');
    const res = await request(app).get('/v1/knowledge-bases').set('x-api-key', 'sk_org_nope');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_API_KEY');
  });

  it('rejects a duplicate organization slug', async () => {
    await createOrg('acme');
    const res = await request(app)
      .post('/admin/organizations')
      .set('x-admin-key', ADMIN_KEY)
      .send({ name: 'Acme 2', slug: 'acme' });
    expect(res.status).toBe(409);
  });
});

describe('knowledge bases and documents', () => {
  it('uploads a document and returns it as pending', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);

    const res = await upload(key, kbId, 'Refunds take 5 days.');

    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ filename: 'faq.txt', mimeType: 'text/plain', status: 'pending', version: 1 });
  });

  it('rejects the same file uploaded twice to one knowledge base', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);
    await upload(key, kbId, 'Refunds take 5 days.');

    const res = await upload(key, kbId, 'Refunds take 5 days.', 'copy.txt');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DUPLICATE_DOCUMENT');
  });

  it('asks before replacing a document with the same filename, and replaces it in place', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);
    const first = (await upload(key, kbId, 'Returns within 45 days.', 'returns.txt')).body.data;

    const refused = await upload(key, kbId, 'Returns within 60 days.', 'returns.txt');
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('DOCUMENT_NAME_EXISTS');

    const replaced = await request(app)
      .post(`/v1/knowledge-bases/${kbId}/documents?replace=true`)
      .set('x-api-key', key)
      .attach('file', Buffer.from('Returns within 60 days.'), 'returns.txt');
    expect(replaced.status).toBe(202);
    expect(replaced.body.data).toMatchObject({ id: first.id, version: 2, status: 'pending' });
    expect(replaced.body.data.contentHash).not.toBe(first.contentHash);

    const list = await request(app).get(`/v1/knowledge-bases/${kbId}/documents`).set('x-api-key', key);
    expect(list.body.data).toHaveLength(1);
  });

  it('rejects unsupported and fake files', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);

    expect((await upload(key, kbId, 'hello', 'notes.docx')).status).toBe(415);
    expect((await upload(key, kbId, 'not really a pdf', 'fake.pdf')).status).toBe(415);
  });

  it('refuses to re-index a document that is still pending', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);
    const docId = (await upload(key, kbId, 'Refunds take 5 days.')).body.data.id;

    const res = await request(app).post(`/v1/documents/${docId}/reindex`).set('x-api-key', key);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DOCUMENT_BUSY');
  });

  it('returns the original file for preview', async () => {
    const key = await createOrg('acme');
    const kbId = await createKnowledgeBase(key);
    const docId = (await upload(key, kbId, 'Refunds take 5 days.', 'refunds.txt')).body.data.id;

    const res = await request(app).get(`/v1/documents/${docId}/file`).set('x-api-key', key);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe("inline; filename*=UTF-8''refunds.txt");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.text).toBe('Refunds take 5 days.');
  });

  it('validates input', async () => {
    const key = await createOrg('acme');
    const res = await request(app).post('/v1/knowledge-bases').set('x-api-key', key).send({ name: '' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');

    const badId = await request(app).get('/v1/documents/not-a-uuid').set('x-api-key', key);
    expect(badId.status).toBe(400);
  });
});

describe('tenant isolation', () => {
  it("never lets one organization see or change another organization's data", async () => {
    const acmeKey = await createOrg('acme');
    const globexKey = await createOrg('globex');
    const kbId = await createKnowledgeBase(acmeKey);
    const docId = (await upload(acmeKey, kbId, 'Acme secret refund policy.')).body.data.id;

    const asGlobex = (method: 'get' | 'delete' | 'post', path: string) =>
      request(app)[method](path).set('x-api-key', globexKey);

    expect((await asGlobex('get', '/v1/knowledge-bases')).body.data).toEqual([]);
    expect((await asGlobex('get', `/v1/knowledge-bases/${kbId}`)).status).toBe(404);
    expect((await asGlobex('get', `/v1/knowledge-bases/${kbId}/documents`)).status).toBe(404);
    expect((await asGlobex('get', `/v1/documents/${docId}`)).status).toBe(404);
    expect((await asGlobex('get', `/v1/documents/${docId}/chunks`)).status).toBe(404);
    expect((await asGlobex('get', `/v1/documents/${docId}/file`)).status).toBe(404);
    expect((await asGlobex('post', `/v1/documents/${docId}/reindex`)).status).toBe(404);
    expect((await asGlobex('delete', `/v1/documents/${docId}`)).status).toBe(404);
    expect((await asGlobex('delete', `/v1/knowledge-bases/${kbId}`)).status).toBe(404);
    expect((await upload(globexKey, kbId, 'sneaky upload')).status).toBe(404);

    // Acme's data is untouched.
    const own = await request(app).get(`/v1/documents/${docId}`).set('x-api-key', acmeKey);
    expect(own.status).toBe(200);
  });
});

describe('platform admin acting as an organization', () => {
  const orgIdOf = async (apiKey: string) =>
    (await request(app).get('/v1/organization').set('x-api-key', apiKey)).body.data.id as string;

  it('lets the admin work inside any organization with x-org-id', async () => {
    const acmeKey = await createOrg('acme');
    await createKnowledgeBase(acmeKey, 'Acme docs');

    const res = await request(app)
      .get('/v1/knowledge-bases')
      .set('x-admin-key', ADMIN_KEY)
      .set('x-org-id', await orgIdOf(acmeKey));

    expect(res.status).toBe(200);
    expect(res.body.data.map((kb: { name: string }) => kb.name)).toEqual(['Acme docs']);
  });

  it('requires the real admin key and an existing organization', async () => {
    const acmeId = await orgIdOf(await createOrg('acme'));
    const asAdmin = (adminKey: string, orgId: string) =>
      request(app).get('/v1/knowledge-bases').set('x-admin-key', adminKey).set('x-org-id', orgId);

    expect((await asAdmin('wrong-admin-key', acmeId)).body.error.code).toBe('INVALID_ADMIN_KEY');
    expect((await asAdmin(ADMIN_KEY, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await asAdmin(ADMIN_KEY, 'not-a-uuid')).status).toBe(400);
  });

  it('ignores x-org-id without the admin key, so an organization cannot switch tenants', async () => {
    const acmeKey = await createOrg('acme');
    const globexKey = await createOrg('globex');
    await createKnowledgeBase(globexKey, 'Globex secrets');

    const res = await request(app)
      .get('/v1/knowledge-bases')
      .set('x-api-key', acmeKey)
      .set('x-org-id', await orgIdOf(globexKey));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]); // Acme's own (empty) list, never Globex's
  });
});

describe('API key rotation', () => {
  it('revokes the old keys and returns a new working key', async () => {
    const oldKey = await createOrg('acme');
    const orgId = (await request(app).get('/v1/organization').set('x-api-key', oldKey)).body.data.id;

    const res = await request(app).post(`/admin/organizations/${orgId}/api-keys/rotate`).set('x-admin-key', ADMIN_KEY);

    expect(res.status).toBe(201);
    expect(res.body.data.revokedKeys).toBe(1);
    const oldKeyResponse = await request(app).get('/v1/knowledge-bases').set('x-api-key', oldKey);
    expect(oldKeyResponse.body.error.code).toBe('INVALID_API_KEY');
    expect((await request(app).get('/v1/knowledge-bases').set('x-api-key', res.body.data.apiKey.key)).status).toBe(200);
  });
});
