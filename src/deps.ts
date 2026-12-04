import { createCachedEmbedder } from './llm/cached-embedder.js';
import { embedTexts, type Embedder } from './llm/embeddings.js';
import { redis } from './lib/redis.js';

// External services the app depends on. Passed into createApp so tests can swap in fakes.
export interface AppDeps {
  embed: Embedder; // used for search queries
}

export function defaultDeps(): AppDeps {
  return { embed: createCachedEmbedder(embedTexts, redis) };
}
