// Retrieval evaluation: for labeled questions, does search return the right document, and how high?
// Compares vector-only, keyword-only, hybrid, and hybrid + LLM relevance check (what the agent uses)
// on the seeded Acme Home knowledge base (or another org that has the same 4 sample documents).
// Usage: npm run seed, wait for documents to be "ready", then: npm run eval:retrieval [-- <org-slug>]
import { readFileSync } from 'node:fs';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/lib/redis.js';
import { createCachedEmbedder } from '../src/llm/cached-embedder.js';
import { openAIChat, type TokenUsage } from '../src/llm/chat.js';
import { embedTexts } from '../src/llm/embeddings.js';
import { createLlmReranker } from '../src/retrieval/rerank.js';
import { hybridSearch, type SearchResult } from '../src/retrieval/search.js';

const ORG_SLUG = process.argv[2] ?? 'acme-home';
const K = 5;
const MODES = ['vector', 'keyword', 'hybrid', 'hybrid + relevance check'] as const;

interface Case {
  question: string;
  expectedDocument: string;
}

async function main() {
  const cases = JSON.parse(readFileSync('samples/eval/retrieval-questions.json', 'utf8')) as Case[];
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM organizations WHERE slug = $1`, [ORG_SLUG]);
  if (!rows[0]) throw new Error(`Organization "${ORG_SLUG}" not found: run npm run seed first`);
  const orgId = rows[0].id;
  const embed = createCachedEmbedder(embedTexts, redis);
  const rerank = createLlmReranker(openAIChat);
  const rerankUsage: TokenUsage = { promptTokens: 0, completionTokens: 0 };

  // Same pipeline as the agent's search tool for the last mode: 8 hybrid candidates, then the check.
  async function search(question: string, mode: (typeof MODES)[number]): Promise<SearchResult[]> {
    if (mode !== 'hybrid + relevance check') return hybridSearch(orgId, question, embed, { limit: K, mode });
    const candidates = await hybridSearch(orgId, question, embed, { limit: 8 });
    const { results, usage } = await rerank(question, candidates);
    rerankUsage.promptTokens += usage.promptTokens;
    rerankUsage.completionTokens += usage.completionTokens;
    return results.slice(0, K);
  }

  console.log(`Evaluating ${cases.length} questions, top ${K} results\n`);
  const summary: Record<string, { hitAt1: number; hitAtK: number; mrr: number }> = {};

  for (const mode of MODES) {
    let hitAt1 = 0;
    let hitAtK = 0;
    let reciprocalRankSum = 0;
    const misses: string[] = [];

    for (const testCase of cases) {
      const results = await search(testCase.question, mode);
      // Rank (1-based) of the first result from the expected document, or 0 if it's missing.
      const rank = results.findIndex((result) => result.filename === testCase.expectedDocument) + 1;
      if (rank === 1) hitAt1++;
      if (rank > 0) {
        hitAtK++;
        reciprocalRankSum += 1 / rank;
      } else {
        misses.push(testCase.question);
      }
    }

    summary[mode] = {
      hitAt1: Number((hitAt1 / cases.length).toFixed(3)),
      hitAtK: Number((hitAtK / cases.length).toFixed(3)),
      mrr: Number((reciprocalRankSum / cases.length).toFixed(3)),
    };
    if (misses.length > 0) console.log(`${mode}: missed ->`, misses);
  }

  console.log('\nhitAt1 = right document ranked first; hitAtK = in the top 5; mrr = mean of 1/rank (1.0 is perfect)');
  console.table(summary);
  console.log(`Relevance check used ${rerankUsage.promptTokens} + ${rerankUsage.completionTokens} tokens in total.`);
}

try {
  await main();
} finally {
  await pool.end();
  await redis.quit();
}
