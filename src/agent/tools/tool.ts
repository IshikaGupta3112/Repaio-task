import type { Logger } from 'pino';
import { z } from 'zod';
import type { TokenUsage, ToolDefinition } from '../../llm/chat.js';
import type { Embedder } from '../../llm/embeddings.js';
import type { Conversation } from '../../modules/conversations/conversations.repo.js';
import type { Customer } from '../../modules/customers/customers.repo.js';
import type { Reranker } from '../../retrieval/rerank.js';
import type { SourceRegistry } from '../citations.js';

// What a tool knows about the current chat. Identity (org, customer, conversation) comes from
// here, i.e. from our server, and NEVER from the model's arguments. So even if a prompt injection
// convinces the model to ask for "customer X's details", the tool can only see this customer.
export interface ToolContext {
  orgId: string;
  conversation: Conversation;
  customer: Customer | null;
  userMessageId: string;
  embed: Embedder;
  rerank: Reranker;
  sources: SourceRegistry;
  addUsage: (usage: TokenUsage) => void; // LLM tokens spent inside tools (e.g. the relevance check)
  log: Logger;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: z.ZodType;
  // Dynamic tool selection: tools that make no sense right now aren't offered to the model.
  isAvailable: (ctx: ToolContext) => boolean;
  run: (args: unknown, ctx: ToolContext) => Promise<unknown>;
}

// An expected failure (e.g. "order not found"). Its code and message are shown to the model so it
// can explain the problem to the customer. Unexpected errors are hidden behind a generic message.
export class ToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

// Helper that keeps each tool's `run` arguments typed from its Zod schema.
export function defineTool<Schema extends z.ZodType>(tool: {
  name: string;
  description: string;
  parameters: Schema;
  isAvailable?: (ctx: ToolContext) => boolean;
  run: (args: z.infer<Schema>, ctx: ToolContext) => Promise<unknown>;
}): AgentTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    isAvailable: tool.isAvailable ?? (() => true),
    run: (args, ctx) => tool.run(args as z.infer<Schema>, ctx),
  };
}

// The Zod schema doubles as the JSON Schema we send to the LLM, so the two can never disagree.
// io: 'input' makes fields with a .default() optional for the model.
export function toToolDefinition(tool: AgentTool): ToolDefinition {
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(tool.parameters, { io: 'input' }) as Record<
    string,
    unknown
  >;
  return { name: tool.name, description: tool.description, parameters };
}
