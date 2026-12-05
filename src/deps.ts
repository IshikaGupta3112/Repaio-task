import { env } from './config/env.js';
import { createCachedEmbedder } from './llm/cached-embedder.js';
import { openAIChat, type ChatClient } from './llm/chat.js';
import { embedTexts, type Embedder } from './llm/embeddings.js';
import { redis } from './lib/redis.js';
import { createLlmReranker, passThroughReranker, type Reranker } from './retrieval/rerank.js';

// External services the app depends on. Passed into createApp so tests can swap in fakes
// (a scripted LLM, a deterministic embedder) and run without calling OpenAI.
export interface AppDeps {
  chat: ChatClient;
  embed: Embedder; // used for search queries
  rerank: Reranker; // relevance check of search results
}

export function defaultDeps(): AppDeps {
  return {
    chat: openAIChat,
    embed: createCachedEmbedder(embedTexts, redis),
    rerank: env.RAG_RERANK ? createLlmReranker(openAIChat) : passThroughReranker,
  };
}
