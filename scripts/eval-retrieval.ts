// Retrieval evaluation: for labeled questions, does search return the right document, and how high?
// Compares vector-only, keyword-only and hybrid search on the seeded Acme Home knowledge base.
// Usage: npm run seed, wait for documents to be "ready", then: npm run eval:retrieval
import { readFileSync } from 'node:fs';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/lib/redis.js';
import { createCachedEmbedder } from '../src/llm/cached-embedder.js';
import { embedTexts } from '../src/llm/embeddings.js';
import { hybridSearch } from '../src/retrieval/search.js';

const ORG_SLUG = 'acme-home';
const K = 5;
const MODES = ['vector', 'keyword', 'hybrid'] as const;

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

  console.log(`Evaluating ${cases.length} questions, top ${K} results\n`);
  const summary: Record<string, { hitAt1: number; hitAtK: number; mrr: number }> = {};

  for (const mode of MODES) {
    let hitAt1 = 0;
    let hitAtK = 0;
    let reciprocalRankSum = 0;
    const misses: string[] = [];

    for (const testCase of cases) {
      const results = await hybridSearch(orgId, testCase.question, embed, { limit: K, mode });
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
}

try {
  await main();
} finally {
  await pool.end();
  await redis.quit();
}
