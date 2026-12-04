import { pool } from '../../db/pool.js';
import type { Citation } from '../../agent/citations.js';

export type ConversationStatus = 'active' | 'escalated' | 'closed';

export interface Conversation {
  id: string;
  orgId: string;
  customerId: string | null;
  knowledgeBaseId: string | null;
  title: string | null;
  status: ConversationStatus;
  summary: string | null;
  summarizedUntilSeq: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface Message {
  id: string;
  seq: number;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  clientMessageId: string | null;
  inReplyTo: string | null;
  citations: Citation[];
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

const CONVERSATION_COLUMNS = `
  id, org_id AS "orgId", customer_id AS "customerId", knowledge_base_id AS "knowledgeBaseId", title,
  status, summary, summarized_until_seq AS "summarizedUntilSeq", created_at AS "createdAt", updated_at AS "updatedAt"`;

const MESSAGE_COLUMNS = `
  id, seq, conversation_id AS "conversationId", role, content, client_message_id AS "clientMessageId",
  in_reply_to AS "inReplyTo", citations, model, prompt_tokens AS "promptTokens",
  completion_tokens AS "completionTokens", cost_usd AS "costUsd", metadata, created_at AS "createdAt"`;

// ---------- Conversations ----------

export async function createConversation(
  orgId: string,
  input: { customerId: string | null; knowledgeBaseId: string | null; title: string | null },
): Promise<Conversation> {
  const { rows } = await pool.query<Conversation>(
    `INSERT INTO conversations (org_id, customer_id, knowledge_base_id, title)
     VALUES ($1, $2, $3, $4)
     RETURNING ${CONVERSATION_COLUMNS}`,
    [orgId, input.customerId, input.knowledgeBaseId, input.title],
  );
  return rows[0]!;
}

// Newest first. Optional filters: one customer's conversations, or one status.
export async function listConversations(
  orgId: string,
  filters: { customerId?: string | undefined; status?: ConversationStatus | undefined; limit: number },
): Promise<Conversation[]> {
  const { rows } = await pool.query<Conversation>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations
     WHERE org_id = $1
       AND ($2::uuid IS NULL OR customer_id = $2)
       AND ($3::text IS NULL OR status = $3)
     ORDER BY updated_at DESC
     LIMIT $4`,
    [orgId, filters.customerId ?? null, filters.status ?? null, filters.limit],
  );
  return rows;
}

export async function getConversation(orgId: string, conversationId: string): Promise<Conversation | null> {
  const { rows } = await pool.query<Conversation>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = $1 AND org_id = $2`,
    [conversationId, orgId],
  );
  return rows[0] ?? null;
}

export async function setConversationStatus(
  orgId: string,
  conversationId: string,
  status: ConversationStatus,
): Promise<Conversation | null> {
  const { rows } = await pool.query<Conversation>(
    `UPDATE conversations SET status = $3 WHERE id = $1 AND org_id = $2 RETURNING ${CONVERSATION_COLUMNS}`,
    [conversationId, orgId, status],
  );
  return rows[0] ?? null;
}

// Saves a new rolling summary, but only if nobody else updated it since we read it
// (summarized_until_seq still equals what we started from). Returns false if we lost that race.
export async function saveConversationSummary(
  conversationId: string,
  summary: string,
  untilSeq: number,
  expectedPreviousSeq: number,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE conversations SET summary = $2, summarized_until_seq = $3
     WHERE id = $1 AND summarized_until_seq = $4`,
    [conversationId, summary, untilSeq, expectedPreviousSeq],
  );
  return rowCount === 1;
}

// ---------- Messages ----------

// Returns null if a message with this clientMessageId already exists in the conversation.
export async function insertUserMessage(
  orgId: string,
  conversationId: string,
  content: string,
  clientMessageId: string | null,
): Promise<Message | null> {
  const { rows } = await pool.query<Message>(
    `INSERT INTO messages (org_id, conversation_id, role, content, client_message_id)
     VALUES ($1, $2, 'user', $3, $4)
     ON CONFLICT (conversation_id, client_message_id) DO NOTHING
     RETURNING ${MESSAGE_COLUMNS}`,
    [orgId, conversationId, content, clientMessageId],
  );
  return rows[0] ?? null;
}

export async function insertAssistantMessage(input: {
  orgId: string;
  conversationId: string;
  inReplyTo: string;
  content: string;
  citations: Citation[];
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  metadata: Record<string, unknown>;
}): Promise<Message> {
  const { rows } = await pool.query<Message>(
    `INSERT INTO messages (org_id, conversation_id, role, content, in_reply_to, citations, model,
                           prompt_tokens, completion_tokens, cost_usd, metadata)
     VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${MESSAGE_COLUMNS}`,
    [
      input.orgId,
      input.conversationId,
      input.content,
      input.inReplyTo,
      JSON.stringify(input.citations),
      input.model,
      input.promptTokens,
      input.completionTokens,
      input.costUsd,
      JSON.stringify(input.metadata),
    ],
  );
  // Bump the conversation's updated_at so "recent conversations" lists stay in order.
  await pool.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [input.conversationId]);
  return rows[0]!;
}

export async function findMessageByClientId(
  conversationId: string,
  clientMessageId: string,
): Promise<Message | null> {
  const { rows } = await pool.query<Message>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = $1 AND client_message_id = $2`,
    [conversationId, clientMessageId],
  );
  return rows[0] ?? null;
}

export async function findReply(userMessageId: string): Promise<Message | null> {
  const { rows } = await pool.query<Message>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE in_reply_to = $1`,
    [userMessageId],
  );
  return rows[0] ?? null;
}

// Full history for the API, oldest first.
export async function listMessages(orgId: string, conversationId: string, limit: number): Promise<Message[]> {
  const { rows } = await pool.query<Message>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages
     WHERE org_id = $1 AND conversation_id = $2
     ORDER BY seq
     LIMIT $3`,
    [orgId, conversationId, limit],
  );
  return rows;
}

// Messages not yet covered by the summary (seq after `afterSeq`), up to and including `untilSeq`,
// keeping only the newest `limit` of them, returned oldest first.
export async function getUnsummarizedMessages(
  conversationId: string,
  afterSeq: number,
  untilSeq: number,
  limit: number,
): Promise<Message[]> {
  // Inner query: newest `limit` messages in the range. Outer query: put them back in time order.
  const { rows } = await pool.query<Message>(
    `SELECT * FROM (
       SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE conversation_id = $1 AND seq > $2 AND seq <= $3
       ORDER BY seq DESC
       LIMIT $4
     ) recent
     ORDER BY seq`,
    [conversationId, afterSeq, untilSeq, limit],
  );
  return rows;
}

// ---------- Tool executions (audit trail) ----------

export interface ToolExecution {
  id: string;
  messageId: string | null;
  toolName: string;
  arguments: unknown;
  result: unknown;
  status: 'succeeded' | 'failed';
  error: string | null;
  durationMs: number;
  createdAt: Date;
}

export async function recordToolExecution(input: {
  orgId: string;
  conversationId: string;
  messageId: string;
  toolName: string;
  arguments: unknown;
  result: unknown;
  status: 'succeeded' | 'failed';
  error: string | null;
  durationMs: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO tool_executions (org_id, conversation_id, message_id, tool_name, arguments, result, status, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.orgId,
      input.conversationId,
      input.messageId,
      input.toolName,
      JSON.stringify(input.arguments ?? null),
      JSON.stringify(input.result ?? null),
      input.status,
      input.error,
      input.durationMs,
    ],
  );
}

export async function listToolExecutions(orgId: string, conversationId: string): Promise<ToolExecution[]> {
  const { rows } = await pool.query<ToolExecution>(
    `SELECT id, message_id AS "messageId", tool_name AS "toolName", arguments, result, status, error,
            duration_ms AS "durationMs", created_at AS "createdAt"
     FROM tool_executions
     WHERE org_id = $1 AND conversation_id = $2
     ORDER BY created_at`,
    [orgId, conversationId],
  );
  return rows;
}
