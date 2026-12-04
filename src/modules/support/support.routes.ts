import { Router } from 'express';
import { z } from 'zod';
import { getOrg } from '../../middleware/auth.js';
import { listEscalations, listTickets } from './support.repo.js';

export const supportRouter = Router();

const ticketsQuery = z.object({
  conversationId: z.uuid().optional(),
  status: z.enum(['open', 'closed']).optional(),
});

const escalationsQuery = z.object({
  status: z.enum(['pending', 'assigned', 'resolved']).optional(),
});

// What the agent's tools created: tickets and human hand-offs (the "support team inbox").
supportRouter.get('/tickets', async (req, res) => {
  res.json({ data: await listTickets(getOrg(req).id, ticketsQuery.parse(req.query)) });
});

supportRouter.get('/escalations', async (req, res) => {
  res.json({ data: await listEscalations(getOrg(req).id, escalationsQuery.parse(req.query)) });
});
