import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import {
  createApiKey,
  createOrganizationWithKey,
  findOrganizationById,
  listOrganizations,
} from './organizations.repo.js';

export const adminRouter = Router();

const createOrganizationBody = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and single dashes')
    .min(2)
    .max(50),
});

const orgIdParams = z.object({ orgId: z.uuid() });
const createApiKeyBody = z.object({ name: z.string().trim().min(1).max(100) });

// Create an organization. The response contains its API key; it is never shown again.
adminRouter.post('/organizations', async (req, res) => {
  const body = createOrganizationBody.parse(req.body);
  const { organization, apiKey } = await createOrganizationWithKey(body);
  res.status(201).json({ data: { organization, apiKey } });
});

adminRouter.get('/organizations', async (_req, res) => {
  res.json({ data: await listOrganizations() });
});

// Issue an additional API key for an organization (e.g. one per environment).
adminRouter.post('/organizations/:orgId/api-keys', async (req, res) => {
  const { orgId } = orgIdParams.parse(req.params);
  const { name } = createApiKeyBody.parse(req.body);

  if (!(await findOrganizationById(orgId))) {
    throw new AppError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');
  }
  res.status(201).json({ data: await createApiKey(orgId, name) });
});
