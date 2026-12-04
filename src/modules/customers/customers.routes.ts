import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import { getCustomer, listCustomers, listOrdersForCustomer } from './customers.repo.js';

export const customersRouter = Router();

const customerParams = z.object({ customerId: z.uuid() });

// Read-only views of the mock customer data (handy for demos: find an email to chat as).
customersRouter.get('/customers', async (req, res) => {
  res.json({ data: await listCustomers(getOrg(req).id) });
});

customersRouter.get('/customers/:customerId/orders', async (req, res) => {
  const { customerId } = customerParams.parse(req.params);
  const orgId = getOrg(req).id;
  if (!(await getCustomer(orgId, customerId))) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
  res.json({ data: await listOrdersForCustomer(orgId, customerId, 50) });
});
