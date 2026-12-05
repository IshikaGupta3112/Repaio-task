import type OpenAI from 'openai';
import { env } from '../config/env.js';
import { openai } from './openai.js';

// Provider-neutral message and tool types. The agent only talks to the ChatClient interface,
// so switching LLM provider means writing one new ChatClient, not touching the agent.
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON text written by the model; validated before use
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatRequest {
  model?: string; // defaults to CHAT_MODEL
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  maxTokens?: number;
  temperature?: number; // 0 = always pick the most likely output (consistent); omitted = model default
  onTextDelta?: (text: string) => void; // called for each streamed piece of the answer
  // Structured output: the model must reply with JSON matching this JSON Schema.
  responseFormat?: { name: string; schema: Record<string, unknown> };
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  model: string;
}

export interface ChatClient {
  complete(request: ChatRequest): Promise<ChatResponse>;
}

// OpenAI implementation. Always streams: the agent gets text as it is generated (for SSE)
// and we assemble the full answer and any tool calls from the pieces.
export const openAIChat: ChatClient = {
  async complete(request) {
    const stream = await openai.chat.completions.create({
      model: request.model ?? env.CHAT_MODEL,
      messages: request.messages.map(toOpenAIMessage),
      tools: request.tools?.map((tool) => ({ type: 'function' as const, function: tool })),
      tool_choice: request.tools?.length ? (request.toolChoice ?? 'auto') : undefined,
      max_completion_tokens: request.maxTokens ?? 1000,
      temperature: request.temperature,
      response_format: request.responseFormat
        ? { type: 'json_schema', json_schema: { ...request.responseFormat, strict: true } }
        : undefined,
      stream: true,
      stream_options: { include_usage: true },
    });

    let content = '';
    let model: string = request.model ?? env.CHAT_MODEL;
    const usage: TokenUsage = { promptTokens: 0, completionTokens: 0 };
    // Tool calls arrive in pieces, keyed by their position in the list.
    const partialCalls = new Map<number, ToolCall>();

    for await (const chunk of stream) {
      model = chunk.model || model;
      if (chunk.usage) {
        usage.promptTokens = chunk.usage.prompt_tokens;
        usage.completionTokens = chunk.usage.completion_tokens;
      }

      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        content += delta.content;
        request.onTextDelta?.(delta.content);
      }

      for (const piece of delta.tool_calls ?? []) {
        const call = partialCalls.get(piece.index) ?? { id: '', name: '', arguments: '' };
        if (piece.id) call.id = piece.id;
        if (piece.function?.name) call.name += piece.function.name;
        if (piece.function?.arguments) call.arguments += piece.function.arguments;
        partialCalls.set(piece.index, call);
      }
    }

    return {
      content: content || null,
      toolCalls: [...partialCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
      usage,
      model,
    };
  },
};

function toOpenAIMessage(message: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
  switch (message.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        tool_calls: message.toolCalls?.length
          ? message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function' as const,
              function: { name: call.name, arguments: call.arguments },
            }))
          : undefined,
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    default:
      return message;
  }
}

// Cost of one LLM call in USD, from the per-million-token prices in the config.
export function estimateCostUsd(usage: TokenUsage): number {
  const cost =
    (usage.promptTokens * env.CHAT_PRICE_INPUT_PER_1M + usage.completionTokens * env.CHAT_PRICE_OUTPUT_PER_1M) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
