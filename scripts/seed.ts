// Loads the demo data: organizations, API keys, knowledge bases + documents, prompt versions,
// customers and orders. Safe to run more than once: existing rows are kept and reused.
// Usage: npm run seed   (the worker must be running to process the uploaded documents)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db/pool.js';
import { AppError } from '../src/lib/errors.js';
import { redis } from '../src/lib/redis.js';
import { uploadDocument } from '../src/modules/documents/documents.service.js';
import { createKnowledgeBase } from '../src/modules/knowledge-bases/knowledge-bases.repo.js';
import { createApiKey, createOrganizationWithKey } from '../src/modules/organizations/organizations.repo.js';
import { createPromptVersion, getActivePrompt } from '../src/modules/prompts/prompts.repo.js';
import { closeDocumentQueue } from '../src/queue/document-queue.js';
import { insertCustomersAndOrders, readMockData, type MockOrg } from './mock-data.js';

// Where the created API keys are written (git-ignored). Override to keep keys of different environments apart.
const OUTPUT_FILE = process.env.SEED_OUTPUT_FILE ?? 'seed-output.json';

async function seedOrganization(org: MockOrg) {
  // Organization + API key. Keys are stored hashed, so for an existing org we can't show the
  // old key again: we create a fresh one instead.
  const { rows: existing } = await pool.query<{ id: string }>(`SELECT id FROM organizations WHERE slug = $1`, [
    org.slug,
  ]);
  let orgId: string;
  let apiKey: string;
  if (existing[0]) {
    orgId = existing[0].id;
    apiKey = (await createApiKey(orgId, `seed ${new Date().toISOString()}`)).key;
  } else {
    const created = await createOrganizationWithKey({ name: org.name, slug: org.slug });
    orgId = created.organization.id;
    apiKey = created.apiKey.key;
  }

  // Knowledge base (reuse if it exists).
  const { rows: kbRows } = await pool.query<{ id: string }>(
    `SELECT id FROM knowledge_bases WHERE org_id = $1 AND name = $2`,
    [orgId, org.knowledgeBase.name],
  );
  const knowledgeBaseId = kbRows[0]?.id ?? (await createKnowledgeBase(orgId, org.knowledgeBase)).id;

  // Documents go through the same upload path as the API (validation, dedupe, queueing).
  // An edited sample file replaces the old version of that document.
  const documents: string[] = [];
  for (const filename of readdirSync(org.documentsFolder).sort()) {
    const buffer = readFileSync(join(org.documentsFolder, filename));
    try {
      const file = { originalname: filename, buffer, size: buffer.length } as Express.Multer.File;
      const document = await uploadDocument(orgId, knowledgeBaseId, file, { replace: true });
      documents.push(`${filename} (queued: ${document.id}, v${document.version})`);
    } catch (err) {
      if (err instanceof AppError && err.code === 'DUPLICATE_DOCUMENT') documents.push(`${filename} (already uploaded)`);
      else throw err;
    }
  }

  // Customers and their orders (safe to re-run).
  await insertCustomersAndOrders(orgId, org.customers);

  // Agent instructions (version 1), only if the org has none yet.
  if (org.prompt && !(await getActivePrompt(orgId))) {
    await createPromptVersion(orgId, { ...org.prompt, activate: true });
  }

  return {
    organization: org.name,
    orgId,
    apiKey,
    knowledgeBaseId,
    documents,
    customers: org.customers.map((customer) => ({
      email: customer.email,
      plan: customer.plan,
      orders: customer.orders.map((order) => `${order.orderNumber} (${order.status})`),
    })),
  };
}

async function main() {
  const data = readMockData();
  const results = [];
  for (const org of data.organizations) results.push(await seedOrganization(org));

  writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify(results, null, 2));
  console.log(`\nSaved to ${OUTPUT_FILE} (git-ignored). Start the worker (npm run dev:worker) to process the documents.`);
}

try {
  await main();
} finally {
  await closeDocumentQueue();
  await pool.end();
  await redis.quit();
}
