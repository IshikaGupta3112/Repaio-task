import type { ChatClient, ChatMessage, TokenUsage } from '../llm/chat.js';
import { resolveCitations, type Citation } from './citations.js';
import { removeRepeatedAnswer } from './repetition.js';
import { runToolCall, type ToolOutcome } from './run-tool.js';
import { toToolDefinition, type AgentTool, type ToolContext } from './tools/tool.js';

// Safety limit on LLM round trips per customer message (stops endless tool loops).
const MAX_STEPS = 5;

// Low randomness: support answers should be consistent and stick to the sources. The default (1)
// occasionally made the model ramble, e.g. write its whole answer twice.
const TEMPERATURE = 0.3;

export type AgentEvent =
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; name: string; arguments: string }
  | { type: 'tool_result'; name: string; status: 'succeeded' | 'failed' };

export type TraceStep =
  | { type: 'llm'; durationMs: number; promptTokens: number; completionTokens: number; toolCalls: string[] }
  | { type: 'tool'; name: string; status: 'succeeded' | 'failed'; durationMs: number; error: string | null };

export interface AgentResult {
  answer: string;
  citations: Citation[];
  usage: TokenUsage;
  model: string | null;
  trace: TraceStep[];
}

export interface AgentInput {
  chat: ChatClient;
  messages: ChatMessage[]; // system prompt + history + the new customer message
  tools: AgentTool[];
  ctx: ToolContext;
  onEvent?: (event: AgentEvent) => void;
}

const FALLBACK_ANSWER =
  "I'm sorry, I couldn't complete that request. Could you rephrase it, or would you like me to connect you with a human agent?";

// The agent loop ("ReAct"-style tool calling):
//   1. Send the conversation + the tool list to the LLM.
//   2. If it answers with text: done.
//   3. If it asks for tools: run them, append the results, and go back to 1.
// The MODEL decides which tool to call (or none); there is no if/else on keywords in our code.
export async function runAgent(input: AgentInput): Promise<AgentResult> {
  const messages = [...input.messages];
  const toolDefinitions = input.tools.map(toToolDefinition);
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0 };
  const trace: TraceStep[] = [];
  let model: string | null = null;

  // Same tool + same arguments twice in one turn (models sometimes repeat themselves):
  // reuse the first result instead of running the action again.
  const doneThisTurn = new Map<string, ToolOutcome>();

  for (let step = 0; step <= MAX_STEPS; step++) {
    // On the last step, force a text answer (tool_choice "none") so the loop always ends.
    const lastStep = step === MAX_STEPS;
    const started = Date.now();
    const response = await input.chat.complete({
      messages,
      tools: toolDefinitions,
      toolChoice: lastStep ? 'none' : 'auto',
      temperature: TEMPERATURE,
      onTextDelta: (text) => input.onEvent?.({ type: 'delta', text }),
    });

    model = response.model;
    usage.promptTokens += response.usage.promptTokens;
    usage.completionTokens += response.usage.completionTokens;
    trace.push({
      type: 'llm',
      durationMs: Date.now() - started,
      promptTokens: response.usage.promptTokens,
      completionTokens: response.usage.completionTokens,
      toolCalls: response.toolCalls.map((call) => call.name),
    });

    if (response.toolCalls.length === 0 || lastStep) {
      // Checked before saving: the text was already streamed, but the saved (and finally shown)
      // answer keeps only one copy if the model wrote it twice.
      const reply = removeRepeatedAnswer(response.content?.trim() || FALLBACK_ANSWER);
      if (reply.repeated) input.ctx.log.warn('Model wrote its answer twice; kept the first copy');
      const { answer, citations } = resolveCitations(reply.text, input.ctx.sources);
      return { answer, citations, usage, model, trace };
    }

    // Keep the model's tool request in the history; each result must follow it with the same id.
    messages.push({ role: 'assistant', content: response.content, toolCalls: response.toolCalls });

    // Run tools one by one: actions like "create ticket" should not race each other.
    for (const call of response.toolCalls) {
      input.onEvent?.({ type: 'tool_call', name: call.name, arguments: call.arguments });

      const key = `${call.name}:${call.arguments.trim()}`;
      const outcome = doneThisTurn.get(key) ?? (await runToolCall(call, input.tools, input.ctx));
      if (!doneThisTurn.has(key)) {
        doneThisTurn.set(key, outcome);
        trace.push({
          type: 'tool',
          name: call.name,
          status: outcome.status,
          durationMs: outcome.durationMs,
          error: outcome.error,
        });
      }

      input.onEvent?.({ type: 'tool_result', name: call.name, status: outcome.status });
      messages.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(outcome.output) });
    }
  }

  // Unreachable (the last step always returns), but TypeScript needs a return.
  return { answer: FALLBACK_ANSWER, citations: [], usage, model, trace };
}
