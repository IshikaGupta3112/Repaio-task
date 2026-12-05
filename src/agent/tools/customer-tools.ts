import { z } from 'zod';
import { findOrderByNumber, getCustomer, listOrdersForCustomer, type Order } from '../../modules/customers/customers.repo.js';
import { defineTool, ToolError } from './tool.js';

// Only offered when the conversation belongs to a known (signed-in) customer.
// It takes NO arguments: it always returns the conversation's own customer, so the model
// can't be tricked into fetching somebody else's details.
export const getCustomerDetails = defineTool({
  name: 'get_customer_details',
  description:
    "Get the signed-in customer's profile (name, email, plan, member since) and their most recent orders. " +
    'Use when the customer asks about their account or refers to "my order" without giving an order number.',
  parameters: z.object({}),
  isAvailable: (ctx) => ctx.customer !== null,
  async run(_args, ctx) {
    const customer = ctx.customer;
    if (!customer) throw new ToolError('NOT_SIGNED_IN', 'The customer is not signed in.');

    const orders = await listOrdersForCustomer(ctx.orgId, customer.id, 5);
    return {
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      plan: customer.plan,
      memberSince: customer.createdAt.toISOString().slice(0, 10),
      recentOrders: orders.map((order) => ({
        orderNumber: order.orderNumber,
        status: order.status,
        placedAt: order.placedAt.toISOString().slice(0, 10),
        total: formatMoney(order.totalCents, order.currency),
      })),
    };
  },
});

export const getOrderStatus = defineTool({
  name: 'get_order_status',
  description:
    'Look up an order by its order number: status, items, total, carrier, tracking number and estimated delivery. ' +
    'If the customer is NOT signed in, you must also pass the email address used for the order (ask for it). ' +
    'If the customer has not given an order number, ask for it (or use get_customer_details when signed in).',
  parameters: z.object({
    orderNumber: z.string().trim().min(1).max(50).describe('Order number, e.g. "ORD-1001"'),
    email: z.email().optional().describe('Email used for the order. Required only when the customer is not signed in.'),
  }),
  async run({ orderNumber, email }, ctx) {
    const order = await findOrderByNumber(ctx.orgId, orderNumber);

    // Same "not found" answer whether the order doesn't exist or belongs to someone else,
    // so nobody can discover other customers' order numbers by guessing.
    const notFound = new ToolError(
      'ORDER_NOT_FOUND',
      `No order ${orderNumber} was found for this customer. Ask them to double-check the number.`,
    );

    if (ctx.customer) {
      if (!order || order.customerId !== ctx.customer.id) throw notFound;
      return describeOrder(order);
    }

    // Anonymous visitor: verify ownership with the order's email address.
    if (!email) {
      throw new ToolError(
        'VERIFICATION_REQUIRED',
        'The customer is not signed in. Ask for the email address used for this order, then call again with it.',
      );
    }
    if (!order) throw notFound;
    const owner = await ownerEmail(order);
    if (owner !== email.trim().toLowerCase()) throw notFound;
    return describeOrder(order);
  },
});

async function ownerEmail(order: Order): Promise<string | null> {
  return (await getCustomer(order.orgId, order.customerId))?.email ?? null;
}

function describeOrder(order: Order) {
  return {
    orderNumber: order.orderNumber,
    status: order.status,
    placedAt: order.placedAt.toISOString().slice(0, 10),
    items: order.items.map((item) => ({ name: item.name, quantity: item.quantity })),
    total: formatMoney(order.totalCents, order.currency),
    carrier: order.carrier,
    trackingNumber: order.trackingNumber,
    estimatedDelivery: order.estimatedDelivery,
  };
}

function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}
