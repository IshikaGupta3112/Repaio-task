// Adds the mock customers and orders (from samples/mock-data.json, organization "acme-home") to any
// existing organization, e.g. one you created in the console. Safe to run more than once.
// Usage: npm run seed:customers -- <organization-slug>
import { pool } from '../src/db/pool.js';
import { redis } from '../src/lib/redis.js';
import { insertCustomersAndOrders, readMockData } from './mock-data.js';

async function main() {
  const slug = process.argv[2];
  if (!slug) throw new Error('Usage: npm run seed:customers -- <organization-slug>');

  const { rows } = await pool.query<{ id: string; name: string }>(`SELECT id, name FROM organizations WHERE slug = $1`, [
    slug,
  ]);
  if (!rows[0]) throw new Error(`No organization with slug "${slug}"`);

  const source = readMockData().organizations.find((org) => org.slug === 'acme-home')!;
  await insertCustomersAndOrders(rows[0].id, source.customers);

  console.log(`Added to ${rows[0].name}:`);
  for (const customer of source.customers) {
    const orders = customer.orders.map((order) => `${order.orderNumber} (${order.status})`).join(', ');
    console.log(`  ${customer.name} <${customer.email}> ${customer.plan}: ${orders}`);
  }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
  await redis.quit();
}
