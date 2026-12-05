import { Router } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import { hybridSearch } from '../../retrieval/search.js';
import { getKnowledgeBase } from '../knowledge-bases/knowledge-bases.repo.js';

const searchBody = z.object({
  query: z.string().trim().min(2).max(500),
  knowledgeBaseId: z.uuid().optional(),
  limit: z.number().int().min(1).max(20).default(5),
  rerank: z.boolean().default(false), // also run the relevance check (adds a "relevance" field)
});

// Direct access to retrieval (same search the agent's tool uses). Useful to inspect what the
// agent will "see" for a question, and for the retrieval evaluation script.
export function createSearchRouter(deps: AppDeps) {
  const router = Router();

  router.post('/search', async (req, res) => {
    const body = searchBody.parse(req.body);
    const orgId = getOrg(req).id;
    if (body.knowledgeBaseId && !(await getKnowledgeBase(orgId, body.knowledgeBaseId))) {
      throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
    }
    const results = await hybridSearch(orgId, body.query, deps.embed, {
      knowledgeBaseId: body.knowledgeBaseId,
      limit: body.limit,
    });
    res.json({ data: body.rerank ? (await deps.rerank(body.query, results)).results : results });
  });

  return router;
}
