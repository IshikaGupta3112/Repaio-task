import { pool } from '../../db/pool.js';

export interface Customer {
  id: string;
  orgId: string;
  name: string;
  email: string;
  phone: string | null;
  plan: string;
  createdAt: Date;
}

export interface OrderItem {
  name: string;
  quantity: number;
  priceCents: number;
}

export interface Order {
  id: string;
  orgId: string;
  customerId: string;
  orderNumber: string;
  status: 'processing' | 'shipped' | 'delivered' | 'cancelled' | 'returned';
  items: OrderItem[];
  totalCents: number;
  currency: string;
  carrier: string | null;
  trackingNumber: string | null;
  estimatedDelivery: string | null; // YYYY-MM-DD
  placedAt: Date;
}

const CUSTOMER_COLUMNS = `
  id, org_id AS "orgId", name, email, phone, plan, created_at AS "createdAt"`;

// to_char keeps the date as plain "YYYY-MM-DD" text (no timezone shifting in JavaScript).
const ORDER_COLUMNS = `
  id, org_id AS "orgId", customer_id AS "customerId", order_number AS "orderNumber", status, items,
  total_cents AS "totalCents", currency, carrier, tracking_number AS "trackingNumber",
  to_char(estimated_delivery, 'YYYY-MM-DD') AS "estimatedDelivery", placed_at AS "placedAt"`;

export async function listCustomers(orgId: string): Promise<Customer[]> {
  const { rows } = await pool.query<Customer>(
    `SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE org_id = $1 ORDER BY name`,
    [orgId],
  );
  return rows;
}

export async function getCustomer(orgId: string, customerId: string): Promise<Customer | null> {
  const { rows } = await pool.query<Customer>(
    `SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = $1 AND org_id = $2`,
    [customerId, orgId],
  );
  return rows[0] ?? null;
}

export async function findCustomerByEmail(orgId: string, email: string): Promise<Customer | null> {
  const { rows } = await pool.query<Customer>(
    `SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE org_id = $1 AND email = $2`,
    [orgId, email.trim().toLowerCase()],
  );
  return rows[0] ?? null;
}

// Order numbers are matched case-insensitively ("ord-1001" finds "ORD-1001").
export async function findOrderByNumber(orgId: string, orderNumber: string): Promise<Order | null> {
  const { rows } = await pool.query<Order>(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE org_id = $1 AND upper(order_number) = upper($2)`,
    [orgId, orderNumber.trim()],
  );
  return rows[0] ?? null;
}

export async function listOrdersForCustomer(orgId: string, customerId: string, limit = 5): Promise<Order[]> {
  const { rows } = await pool.query<Order>(
    `SELECT ${ORDER_COLUMNS} FROM orders
     WHERE org_id = $1 AND customer_id = $2
     ORDER BY placed_at DESC
     LIMIT $3`,
    [orgId, customerId, limit],
  );
  return rows;
}
