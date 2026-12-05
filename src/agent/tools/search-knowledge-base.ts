import { z } from 'zod';
import type { RankedResult } from '../../retrieval/rerank.js';
import { hybridSearch } from '../../retrieval/search.js';
import { defineTool } from './tool.js';

// RAG as a tool: the model decides WHEN to search (not for "hi" or "thanks") and WHAT to search
// for (it can rewrite a vague follow-up like "and for electronics?" into a full query).
export const searchKnowledgeBase = defineTool({
  name: 'search_knowledge_base',
  description:
    "Search the company's knowledge base (policies, shipping, returns, warranty, products, how-to guides). " +
    'Use it before answering ANY question about the company, its products or its rules. ' +
    'Write a clear, standalone search query (include context from earlier messages if needed). ' +
    'Returns numbered sources; cite them in your answer as [1], [2].',
  parameters: z.object({
    query: z.string().trim().min(2).max(300).describe('Standalone search query, e.g. "return policy for opened electronics"'),
  }),
  async run({ query }, ctx) {
    // Search wide (8 candidates), then let the relevance check keep the ones that really answer.
    const found = await hybridSearch(ctx.orgId, query, ctx.embed, {
      knowledgeBaseId: ctx.conversation.knowledgeBaseId,
      limit: 8,
    });
    const { results, usage } = await ctx.rerank(query, found);
    ctx.addUsage(usage);

    const toSource = (result: RankedResult) => ({
      sourceId: ctx.sources.add(result),
      document: result.filename,
      page: result.pageNumber,
      content: result.content,
    });

    const answering = results.filter((result) => result.relevance === 'answers' || result.relevance === 'unchecked');
    if (answering.length > 0) return { results: answering.slice(0, 5).map(toSource) };

    // Only loosely related chunks (same topic or keyword, no actual answer). This is where models
    // tend to stitch an answer together, so say it explicitly.
    if (results.length > 0) {
      return {
        coverage: 'related_only',
        results: results.slice(0, 3).map(toSource),
        note: 'None of these passages answer the question; they only mention related topics. Tell the customer you do not have specific information about this. You may mention a clearly relevant fact from them (with its citation), but do not present it as the answer and do not build steps or a procedure from it. Offer a support ticket or a human agent.',
      };
    }

    return {
      results: [],
      note: 'Nothing relevant found. Do not guess or use outside knowledge: tell the customer you do not have that information and offer a support ticket or a human agent.',
    };
  },
});
