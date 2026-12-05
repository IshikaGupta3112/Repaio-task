import type { Logger } from 'pino';
import { runAgent, type AgentEvent } from '../../agent/agent.js';
import { SourceRegistry } from '../../agent/citations.js';
import { loadRecentHistory, summarizeIfNeeded } from '../../agent/memory.js';
import { detectPromptInjection, INJECTION_NOTICE } from '../../agent/prompt-injection.js';
import {
  BASE_PROMPT_VERSION,
  buildSystemPrompt,
  DEFAULT_AGENT_NAME,
  DEFAULT_INSTRUCTIONS,
} from '../../agent/system-prompt.js';
import { availableTools } from '../../agent/tools/index.js';
import type { ToolContext } from '../../agent/tools/tool.js';
import type { AppDeps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { acquireLock, releaseLock } from '../../lib/lock.js';
import { redis } from '../../lib/redis.js';
import { estimateCostUsd, type ChatMessage, type TokenUsage } from '../../llm/chat.js';
import { getCustomer } from '../customers/customers.repo.js';
import type { Organization } from '../organizations/organizations.repo.js';
import { getActivePrompt } from '../prompts/prompts.repo.js';
import {
  findMessageByClientId,
  findReply,
  getConversation,
  insertAssistantMessage,
  insertUserMessage,
  type Conversation,
  type Message,
} from './conversations.repo.js';

// Longer than any normal turn (several LLM calls + tools); expires on its own if a process dies.
const LOCK_TTL_MS = 120_000;

export interface ChatTurnResult {
  userMessage: Message;
  assistantMessage: Message;
  replayed: boolean; // true = this clientMessageId was already answered; nothing was re-run
}

// A turn that passed all checks and holds the conversation lock, ready to run.
export interface PreparedTurn {
  conversation: Conversation;
  userMessage: Message;
  lockKey: string;
  lockToken: string;
}

// Step 1 (fast, before any streaming starts): validate, de-duplicate, lock, save the user message.
// Split from runTurn so errors here can still be returned as normal JSON errors.
export async function prepareTurn(
  orgId: string,
  conversationId: string,
  content: string,
  clientMessageId: string | null,
): Promise<{ kind: 'replay'; result: ChatTurnResult } | { kind: 'run'; turn: PreparedTurn }> {
  const conversation = await getConversation(orgId, conversationId);
  if (!conversation) throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
  if (conversation.status === 'closed') {
    throw new AppError(409, 'CONVERSATION_CLOSED', 'This conversation is closed; start a new one');
  }

  // Client retry (e.g. after a timeout) of a message we already answered: return the stored
  // answer instead of running the agent (and its tools) a second time.
  const replay = clientMessageId ? await findAnsweredMessage(conversation.id, clientMessageId) : null;
  if (replay) return { kind: 'replay', result: replay };

  // One turn at a time per conversation, so two quick messages can't interleave their history
  // or both trigger the same action.
  const lockKey = `lock:conversation:${conversation.id}`;
  const lockToken = await acquireLock(redis, lockKey, LOCK_TTL_MS);
  if (!lockToken) {
    throw new AppError(409, 'CONVERSATION_BUSY', 'The assistant is still answering the previous message');
  }

  try {
    let userMessage = await insertUserMessage(orgId, conversation.id, content, clientMessageId);
    if (!userMessage) {
      // This clientMessageId exists but was never answered (the earlier attempt failed): answer it now.
      userMessage = (await findMessageByClientId(conversation.id, clientMessageId!))!;
      const reply = await findReply(userMessage.id);
      if (reply) {
        await releaseLock(redis, lockKey, lockToken);
        return { kind: 'replay', result: { userMessage, assistantMessage: reply, replayed: true } };
      }
    }
    return { kind: 'run', turn: { conversation, userMessage, lockKey, lockToken } };
  } catch (err) {
    await releaseLock(redis, lockKey, lockToken);
    throw err;
  }
}

async function findAnsweredMessage(conversationId: string, clientMessageId: string): Promise<ChatTurnResult | null> {
  const userMessage = await findMessageByClientId(conversationId, clientMessageId);
  if (!userMessage) return null;
  const assistantMessage = await findReply(userMessage.id);
  return assistantMessage ? { userMessage, assistantMessage, replayed: true } : null;
}

// Step 2: build the prompt, run the agent loop, save the answer. Always releases the lock.
export async function runTurn(
  deps: AppDeps,
  org: Organization,
  turn: PreparedTurn,
  log: Logger,
  onEvent?: (event: AgentEvent) => void,
): Promise<ChatTurnResult> {
  const { conversation, userMessage } = turn;
  const started = Date.now();

  try {
    const [customer, prompt, history] = await Promise.all([
      conversation.customerId ? getCustomer(org.id, conversation.customerId) : null,
      getActivePrompt(org.id),
      loadRecentHistory(conversation, userMessage.seq),
    ]);

    const systemPrompt = buildSystemPrompt({
      organizationName: org.name,
      agentName: prompt?.agentName ?? DEFAULT_AGENT_NAME,
      instructions: prompt?.instructions ?? DEFAULT_INSTRUCTIONS,
      customer,
      conversationStatus: conversation.status,
      summary: conversation.summary,
      today: new Date().toISOString().slice(0, 10),
    });

    const injection = detectPromptInjection(userMessage.content);
    if (injection.suspected) {
      log.warn({ conversationId: conversation.id, matches: injection.matches }, 'Possible prompt injection');
    }

    // History ends with the new customer message; the security notice goes right before it.
    const previous = history.filter((message) => message.id !== userMessage.id);
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...previous.map((message): ChatMessage => ({ role: message.role, content: message.content })),
      ...(injection.suspected ? [{ role: 'system' as const, content: INJECTION_NOTICE }] : []),
      { role: 'user', content: userMessage.content },
    ];

    // Tokens spent by LLM calls inside tools (the relevance check), added to this reply's usage.
    const toolUsage: TokenUsage = { promptTokens: 0, completionTokens: 0 };
    const ctx: ToolContext = {
      orgId: org.id,
      conversation,
      customer,
      userMessageId: userMessage.id,
      embed: deps.embed,
      rerank: deps.rerank,
      sources: new SourceRegistry(),
      addUsage: (usage) => {
        toolUsage.promptTokens += usage.promptTokens;
        toolUsage.completionTokens += usage.completionTokens;
      },
      log,
    };
    const tools = availableTools(ctx);

    const result = await runAgent({ chat: deps.chat, messages, tools, ctx, onEvent });
    const usage: TokenUsage = {
      promptTokens: result.usage.promptTokens + toolUsage.promptTokens,
      completionTokens: result.usage.completionTokens + toolUsage.completionTokens,
    };

    const assistantMessage = await insertAssistantMessage({
      orgId: org.id,
      conversationId: conversation.id,
      inReplyTo: userMessage.id,
      content: result.answer,
      citations: result.citations,
      model: result.model,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      costUsd: estimateCostUsd(usage),
      metadata: {
        latencyMs: Date.now() - started,
        promptVersion: prompt?.version ?? null,
        basePromptVersion: BASE_PROMPT_VERSION,
        toolsOffered: tools.map((tool) => tool.name),
        historyMessages: previous.length,
        usedSummary: conversation.summary !== null,
        injectionSuspected: injection.suspected,
        relevanceCheckTokens: toolUsage.promptTokens + toolUsage.completionTokens,
        trace: result.trace,
      },
    });

    log.info(
      {
        conversationId: conversation.id,
        latencyMs: Date.now() - started,
        tools: result.trace.filter((step) => step.type === 'tool').map((step) => step.name),
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
      },
      'Chat turn completed',
    );

    // Memory upkeep after the answer is saved; the customer doesn't wait for it.
    summarizeIfNeeded(org.id, conversation.id, deps.chat, log).catch((err) =>
      log.warn({ err, conversationId: conversation.id }, 'Conversation summary failed'),
    );

    return { userMessage, assistantMessage, replayed: false };
  } catch (err) {
    if (err instanceof AppError) throw err;
    // LLM provider down, bad API key, timeout... The customer's message is saved; resending it
    // with the same clientMessageId answers it without creating a duplicate.
    log.error({ err, conversationId: conversation.id }, 'Chat turn failed');
    throw new AppError(
      502,
      'ASSISTANT_UNAVAILABLE',
      'The assistant could not answer right now. Please retry (send the same clientMessageId to avoid duplicates).',
    );
  } finally {
    await releaseLock(redis, turn.lockKey, turn.lockToken).catch((err) =>
      log.warn({ err }, 'Failed to release conversation lock'),
    );
  }
}
