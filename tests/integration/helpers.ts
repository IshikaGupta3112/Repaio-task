import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import { EMBEDDING_DIMENSIONS } from '../../src/config/env.js';
import { pool } from '../../src/db/pool.js';
import { handleDocumentJob } from '../../src/ingestion/document-job.js';
import type { ChatClient, ChatRequest } from '../../src/llm/chat.js';
import type { Embedder } from '../../src/llm/embeddings.js';
import { saveDocumentFile } from '../../src/modules/documents/documents.repo.js';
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

// ---------- Chat helpers ----------

export interface ScriptedStep {
  content?: string;
  toolCalls?: { name: string; arguments: Record<string, unknown> | string }[];
}

// A fake LLM that replays a script: each call to complete() returns the next step.
// It also records every request, so tests can check what the agent sent (tools offered, prompt...).
export function scriptedChat(steps: ScriptedStep[]): ChatClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let call = 0;
  return {
    requests,
    async complete(request) {
      requests.push(request);
      const step = steps[call++] ?? { content: 'Done.' };
      if (step.content) request.onTextDelta?.(step.content);
      return {
        content: step.content ?? null,
        toolCalls: (step.toolCalls ?? []).map((toolCall, i) => ({
          id: `call_${call}_${i}`,
          name: toolCall.name,
          arguments: typeof toolCall.arguments === 'string' ? toolCall.arguments : JSON.stringify(toolCall.arguments),
        })),
        usage: { promptTokens: 100, completionTokens: 20 },
        model: 'fake-model',
      };
    },
  };
}

// Two customers with one order each, inserted straight into the database.
export async function seedCustomers(orgId: string) {
  const { rows: customers } = await pool.query<{ id: string; email: string }>(
    `INSERT INTO customers (org_id, name, email, plan) VALUES
       ($1, 'Jane Doe', 'jane@example.com', 'premium'),
       ($1, 'John Roe', 'john@example.com', 'standard')
     RETURNING id, email`,
    [orgId],
  );
  const jane = customers.find((c) => c.email === 'jane@example.com')!;
  const john = customers.find((c) => c.email === 'john@example.com')!;
  await pool.query(
    `INSERT INTO orders (org_id, customer_id, order_number, status, items, total_cents, carrier, tracking_number)
     VALUES ($1, $2, 'ORD-1001', 'shipped', '[{"name":"Blender","quantity":1,"priceCents":4999}]', 4999, 'UPS', '1Z999'),
            ($1, $3, 'ORD-2001', 'processing', '[{"name":"Toaster","quantity":1,"priceCents":2999}]', 2999, NULL, NULL)`,
    [orgId, jane.id, john.id],
  );
  return { jane, john };
}

// Adds a TXT document to a knowledge base and processes it right away (fake embeddings).
export async function addProcessedDocument(orgId: string, knowledgeBaseId: string, text: string, filename = 'policy.txt') {
  const data = Buffer.from(text);
  const result = await saveDocumentFile({
    orgId,
    knowledgeBaseId,
    filename,
    mimeType: 'text/plain',
    contentHash: createHash('sha256').update(data).digest('hex'),
    data,
  });
  if (result.outcome !== 'created') throw new Error(`Document not created: ${result.outcome}`);
  await handleDocumentJob(fakeJob({ documentId: result.document.id, orgId, version: 1 }), fakeEmbedder);
  return result.document;
}
