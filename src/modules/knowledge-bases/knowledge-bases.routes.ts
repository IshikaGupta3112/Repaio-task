import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
} from './knowledge-bases.repo.js';

export const knowledgeBasesRouter = Router();

const createKnowledgeBaseBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
});

const knowledgeBaseParams = z.object({ knowledgeBaseId: z.uuid() });

knowledgeBasesRouter.post('/knowledge-bases', async (req, res) => {
  const body = createKnowledgeBaseBody.parse(req.body);
  res.status(201).json({ data: await createKnowledgeBase(getOrg(req).id, body) });
});

knowledgeBasesRouter.get('/knowledge-bases', async (req, res) => {
  res.json({ data: await listKnowledgeBases(getOrg(req).id) });
});

knowledgeBasesRouter.get('/knowledge-bases/:knowledgeBaseId', async (req, res) => {
  const { knowledgeBaseId } = knowledgeBaseParams.parse(req.params);
  const knowledgeBase = await getKnowledgeBase(getOrg(req).id, knowledgeBaseId);
  if (!knowledgeBase) throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
  res.json({ data: knowledgeBase });
});

knowledgeBasesRouter.delete('/knowledge-bases/:knowledgeBaseId', async (req, res) => {
  const { knowledgeBaseId } = knowledgeBaseParams.parse(req.params);
  if (!(await deleteKnowledgeBase(getOrg(req).id, knowledgeBaseId))) {
    throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
  }
  res.status(204).end();
});
