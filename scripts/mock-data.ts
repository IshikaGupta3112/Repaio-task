// Shared by the seed scripts: reads samples/mock-data.json and inserts mock customers and orders.
import { readFileSync } from 'node:fs';
import { pool } from '../src/db/pool.js';

export interface MockOrder {
  orderNumber: string;
  status: string;
  items: { name: string; quantity: number; priceCents: number }[];
  totalCents: number;
  carrier: string | null;
  trackingNumber: string | null;
  estimatedDelivery: string | null;
  placedAt: string;
}

export interface MockCustomer {
  name: string;
  email: string;
  phone: string | null;
  plan: string;
  orders: MockOrder[];
}

export interface MockOrg {
  name: string;
  slug: string;
  knowledgeBase: { name: string; description: string };
  documentsFolder: string;
  prompt: { agentName: string; instructions: string } | null;
  customers: MockCustomer[];
}

export function readMockData(): { organizations: MockOrg[] } {
  return JSON.parse(readFileSync('samples/mock-data.json', 'utf8')) as { organizations: MockOrg[] };
}

// Inserts customers and their orders into an organization. ON CONFLICT DO NOTHING keeps re-runs
// from duplicating them (customer email and order number are unique per organization).
export async function insertCustomersAndOrders(orgId: string, customers: MockCustomer[]): Promise<void> {
  for (const customer of customers) {
    await pool.query(
      `INSERT INTO customers (org_id, name, email, phone, plan) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, email) DO NOTHING`,
      [orgId, customer.name, customer.email.toLowerCase(), customer.phone, customer.plan],
    );
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM customers WHERE org_id = $1 AND email = $2`, [
      orgId,
      customer.email.toLowerCase(),
    ]);
    for (const order of customer.orders) {
      await pool.query(
        `INSERT INTO orders (org_id, customer_id, order_number, status, items, total_cents, carrier,
                             tracking_number, estimated_delivery, placed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (org_id, order_number) DO NOTHING`,
        [
          orgId,
          rows[0]!.id,
          order.orderNumber,
          order.status,
          JSON.stringify(order.items),
          order.totalCents,
          order.carrier,
          order.trackingNumber,
          order.estimatedDelivery,
          order.placedAt,
        ],
      );
    }
  }
}
