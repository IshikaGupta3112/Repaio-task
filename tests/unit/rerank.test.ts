import { describe, expect, it } from 'vitest';
import type { ChatClient } from '../../src/llm/chat.js';
import { applyGrades, createLlmReranker } from '../../src/retrieval/rerank.js';
import type { SearchResult } from '../../src/retrieval/search.js';

const result = (chunkId: string): SearchResult => ({
  chunkId,
  documentId: 'doc',
  knowledgeBaseId: 'kb',
  filename: `${chunkId}.txt`,
  pageNumber: null,
  chunkIndex: 0,
  content: `content ${chunkId}`,
  similarity: 0.5,
  score: 0.03,
});

// A fake LLM that always replies with the given text.
const replying = (content: string): ChatClient => ({
  complete: async () => ({ content, toolCalls: [], usage: { promptTokens: 10, completionTokens: 2 }, model: 'fake' }),
});

describe('applyGrades', () => {
  it('puts answering chunks first, keeps search order within a grade, drops irrelevant ones', () => {
    const grades = new Map([
      [1, 'related' as const],
      [2, 'irrelevant' as const],
      [3, 'answers' as const],
      [4, 'answers' as const],
    ]);
    const ranked = applyGrades([result('a'), result('b'), result('c'), result('d')], grades);
    expect(ranked.map((r) => `${r.chunkId}:${r.relevance}`)).toEqual(['c:answers', 'd:answers', 'a:related']);
  });

  it('treats chunks the grader skipped as related', () => {
    expect(applyGrades([result('a')], new Map())[0]!.relevance).toBe('related');
  });
});

describe('createLlmReranker', () => {
  it('uses the grades from a valid structured reply', async () => {
    const rerank = createLlmReranker(
      replying(JSON.stringify({ grades: [{ passage: 1, relevance: 'irrelevant' }, { passage: 2, relevance: 'answers' }] })),
    );
    const outcome = await rerank('question', [result('a'), result('b')]);
    expect(outcome.graded).toBe(true);
    expect(outcome.results.map((r) => r.chunkId)).toEqual(['b']);
    expect(outcome.usage).toEqual({ promptTokens: 10, completionTokens: 2 });
  });

  it('falls back to unchecked results when the reply is not valid', async () => {
    for (const reply of ['not json', JSON.stringify({ grades: [{ passage: 1, relevance: 'maybe' }] })]) {
      const outcome = await createLlmReranker(replying(reply))('question', [result('a')]);
      expect(outcome.graded).toBe(false);
      expect(outcome.results.map((r) => r.relevance)).toEqual(['unchecked']);
    }
  });
});
