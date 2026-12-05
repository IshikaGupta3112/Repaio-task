import { Router } from 'express';
import { getOrg } from '../../middleware/auth.js';

export const organizationRouter = Router();

// "Who am I": the organization this API key belongs to.
organizationRouter.get('/organization', (req, res) => {
  res.json({ data: getOrg(req) });
});
