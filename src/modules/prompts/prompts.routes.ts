import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import { activatePromptVersion, createPromptVersion, getActivePrompt, listPromptVersions } from './prompts.repo.js';

export const promptsRouter = Router();

const createPromptBody = z.object({
  agentName: z.string().trim().min(1).max(100),
  instructions: z.string().trim().min(10).max(8000),
  activate: z.boolean().default(true),
});

const versionParams = z.object({ version: z.coerce.number().int().positive() });

// Save new agent instructions (persona, tone, business rules) as a new version.
promptsRouter.post('/prompts', async (req, res) => {
  const body = createPromptBody.parse(req.body);
  res.status(201).json({ data: await createPromptVersion(getOrg(req).id, body) });
});

promptsRouter.get('/prompts', async (req, res) => {
  res.json({ data: await listPromptVersions(getOrg(req).id) });
});

promptsRouter.get('/prompts/active', async (req, res) => {
  const prompt = await getActivePrompt(getOrg(req).id);
  if (!prompt) throw new AppError(404, 'NO_ACTIVE_PROMPT', 'No custom prompt is active; the default prompt is used');
  res.json({ data: prompt });
});

// Roll back (or forward) to another saved version.
promptsRouter.post('/prompts/:version/activate', async (req, res) => {
  const { version } = versionParams.parse(req.params);
  const prompt = await activatePromptVersion(getOrg(req).id, version);
  if (!prompt) throw new AppError(404, 'PROMPT_VERSION_NOT_FOUND', `Prompt version ${version} not found`);
  res.json({ data: prompt });
});
