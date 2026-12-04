import { EMBEDDING_DIMENSIONS, env } from '../config/env.js';
import { openai } from './openai.js';

// Turns texts into vectors. A function type so tests can swap in a fake without calling OpenAI.
export type Embedder = (texts: string[]) => Promise<number[][]>;

// OpenAI accepts many inputs per request; batching keeps requests few and well under size limits.
const BATCH_SIZE = 100;

export const embedTexts: Embedder = async (texts) => {
  const vectors: number[][] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const response = await openai.embeddings.create({
      model: env.EMBEDDING_MODEL,
      input: texts.slice(i, i + BATCH_SIZE),
      dimensions: EMBEDDING_DIMENSIONS,
    });
    // Each result carries the index of its input; sort to be certain vectors line up with texts.
    const ordered = [...response.data].sort((a, b) => a.index - b.index);
    vectors.push(...ordered.map((item) => item.embedding));
  }

  return vectors;
};
