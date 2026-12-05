import type { ToolCall } from '../llm/chat.js';
import { recordToolExecution } from '../modules/conversations/conversations.repo.js';
import { ToolError, type AgentTool, type ToolContext } from './tools/tool.js';

const TOOL_TIMEOUT_MS = 15_000;

export interface ToolOutcome {
  name: string;
  status: 'succeeded' | 'failed';
  output: unknown; // what we send back to the model
  error: string | null;
  durationMs: number;
}

// Runs one tool call from the model. Never throws: every problem becomes a structured error the
// model can read and react to (fix its arguments, apologise, offer a ticket...). Every call is
// recorded in tool_executions for auditing and debugging.
export async function runToolCall(call: ToolCall, tools: AgentTool[], ctx: ToolContext): Promise<ToolOutcome> {
  const started = Date.now();
  let args: unknown = null;

  const finish = async (status: ToolOutcome['status'], output: unknown, error: string | null) => {
    const outcome: ToolOutcome = { name: call.name, status, output, error, durationMs: Date.now() - started };
    await recordToolExecution({
      orgId: ctx.orgId,
      conversationId: ctx.conversation.id,
      messageId: ctx.userMessageId,
      toolName: call.name,
      arguments: args,
      result: output,
      status,
      error,
      durationMs: outcome.durationMs,
    }).catch((err) => ctx.log.warn({ err, tool: call.name }, 'Failed to record tool execution'));
    return outcome;
  };

  const tool = tools.find((candidate) => candidate.name === call.name);
  if (!tool) {
    return finish('failed', { error: 'UNKNOWN_TOOL', message: `Tool "${call.name}" is not available.` }, 'Unknown tool');
  }

  // The model writes arguments as JSON text; it can be malformed.
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return finish(
      'failed',
      { error: 'INVALID_ARGUMENTS', message: 'Arguments were not valid JSON. Call the tool again with valid JSON.' },
      'Invalid JSON arguments',
    );
  }

  // Validate against the tool's Zod schema: wrong types, missing fields, bad enum values...
  const parsed = tool.parameters.safeParse(args);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`);
    return finish(
      'failed',
      { error: 'INVALID_ARGUMENTS', message: 'Fix these arguments and call the tool again.', details },
      `Invalid arguments: ${details.join('; ')}`,
    );
  }

  try {
    const result = await withTimeout(tool.run(parsed.data, ctx), TOOL_TIMEOUT_MS);
    return finish('succeeded', result, null);
  } catch (err) {
    if (err instanceof ToolError) {
      return finish('failed', { error: err.code, message: err.message }, err.message);
    }
    // Unexpected failure (database down, bug...): log details, give the model a safe generic message.
    ctx.log.error({ err, tool: call.name }, 'Tool execution failed');
    return finish(
      'failed',
      {
        error: 'TOOL_FAILED',
        message: 'This action is temporarily unavailable. Apologise, and offer to create a ticket or connect a human agent.',
      },
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Tool timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
