import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import type { Embedder } from './embeddings.js';

const TTL_SECONDS = 7 * 24 * 3600;

// Wraps an embedder with a Redis cache. Customers ask the same questions again and again,
// so search queries often repeat: a cache hit skips an OpenAI call (faster and free).
// If Redis has a problem we just call the embedder; the cache is an optimization, not a dependency.
export function createCachedEmbedder(embed: Embedder, redis: Redis): Embedder {
  return async (texts) => {
    const keys = texts.map(
      (text) => `embedding:${env.EMBEDDING_MODEL}:${createHash('sha256').update(text).digest('hex')}`,
    );

    let cached: (string | null)[] = texts.map(() => null);
    try {
      cached = await redis.mget(...keys);
    } catch (err) {
      logger.warn({ err }, 'Embedding cache read failed');
    }

    const missing = texts.map((_, i) => i).filter((i) => cached[i] === null);
    const fresh = missing.length > 0 ? await embed(missing.map((i) => texts[i]!)) : [];

    if (fresh.length > 0) {
      const write = redis.multi();
      missing.forEach((textIndex, i) => write.set(keys[textIndex]!, JSON.stringify(fresh[i]), 'EX', TTL_SECONDS));
      write.exec().catch((err) => logger.warn({ err }, 'Embedding cache write failed'));
    }

    const freshByIndex = new Map(missing.map((textIndex, i) => [textIndex, fresh[i]!]));
    return texts.map((_, i) => freshByIndex.get(i) ?? (JSON.parse(cached[i]!) as number[]));
  };
}
