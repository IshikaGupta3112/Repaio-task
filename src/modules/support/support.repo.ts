import { randomInt } from 'node:crypto';
import { pool, withTransaction } from '../../db/pool.js';

export type TicketCategory = 'order' | 'billing' | 'technical' | 'account' | 'product' | 'other';
export type Priority = 'low' | 'medium' | 'high' | 'urgent';

export interface SupportTicket {
  id: string;
  conversationId: string;
  customerId: string | null;
  contactEmail: string | null;
  ticketNumber: string;
  subject: string;
  description: string;
  category: TicketCategory;
  priority: Priority;
  status: 'open' | 'closed';
  createdAt: Date;
}

export interface Escalation {
  id: string;
  conversationId: string;
  reason: string;
  priority: Priority;
  status: 'pending' | 'assigned' | 'resolved';
  createdAt: Date;
}

const TICKET_COLUMNS = `
  id, conversation_id AS "conversationId", customer_id AS "customerId", contact_email AS "contactEmail",
  ticket_number AS "ticketNumber",
  subject, description, category, priority, status, created_at AS "createdAt"`;

const ESCALATION_COLUMNS = `
  id, conversation_id AS "conversationId", reason, priority, status, created_at AS "createdAt"`;

// Readable ticket number like "TCK-7KQ2MX" (no 0/O/1/I so it's easy to read out loud).
function newTicketNumber(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += alphabet[randomInt(alphabet.length)];
  return `TCK-${code}`;
}

// Creates a ticket unless this conversation already has an OPEN ticket in the same category.
// The unique index decides (not an earlier SELECT), so even two simultaneous calls make one ticket.
export async function createTicketOnce(input: {
  orgId: string;
  conversationId: string;
  customerId: string | null;
  contactEmail: string;
  subject: string;
  description: string;
  category: TicketCategory;
  priority: Priority;
}): Promise<{ ticket: SupportTicket; created: boolean }> {
  // Try to insert. If an open ticket with the same (conversation, category) exists, insert nothing.
  const { rows } = await pool.query<SupportTicket>(
    `INSERT INTO support_tickets (org_id, conversation_id, customer_id, contact_email, ticket_number, subject,
                                  description, category, priority)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (conversation_id, category) WHERE status = 'open' DO NOTHING
     RETURNING ${TICKET_COLUMNS}`,
    [
      input.orgId,
      input.conversationId,
      input.customerId,
      input.contactEmail,
      newTicketNumber(),
      input.subject,
      input.description,
      input.category,
      input.priority,
    ],
  );
  if (rows[0]) return { ticket: rows[0], created: true };

  // Nothing inserted: return the ticket that's already open.
  const existing = await pool.query<SupportTicket>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets
     WHERE org_id = $1 AND conversation_id = $2 AND category = $3 AND status = 'open'`,
    [input.orgId, input.conversationId, input.category],
  );
  return { ticket: existing.rows[0]!, created: false };
}

// Escalates a conversation once: creates the escalation (unless one is already open) and marks
// the conversation "escalated", in one transaction so the two can't disagree.
export async function escalateOnce(input: {
  orgId: string;
  conversationId: string;
  reason: string;
  priority: Priority;
}): Promise<{ escalation: Escalation; created: boolean }> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<Escalation>(
      `INSERT INTO escalations (org_id, conversation_id, reason, priority)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (conversation_id) WHERE status <> 'resolved' DO NOTHING
       RETURNING ${ESCALATION_COLUMNS}`,
      [input.orgId, input.conversationId, input.reason, input.priority],
    );

    await client.query(`UPDATE conversations SET status = 'escalated' WHERE id = $1 AND org_id = $2`, [
      input.conversationId,
      input.orgId,
    ]);

    if (rows[0]) return { escalation: rows[0], created: true };

    const existing = await client.query<Escalation>(
      `SELECT ${ESCALATION_COLUMNS} FROM escalations
       WHERE org_id = $1 AND conversation_id = $2 AND status <> 'resolved'`,
      [input.orgId, input.conversationId],
    );
    return { escalation: existing.rows[0]!, created: false };
  });
}

export async function listTickets(
  orgId: string,
  filters: { conversationId?: string | undefined; status?: 'open' | 'closed' | undefined },
): Promise<SupportTicket[]> {
  const { rows } = await pool.query<SupportTicket>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets
     WHERE org_id = $1
       AND ($2::uuid IS NULL OR conversation_id = $2)
       AND ($3::text IS NULL OR status = $3)
     ORDER BY created_at DESC
     LIMIT 200`,
    [orgId, filters.conversationId ?? null, filters.status ?? null],
  );
  return rows;
}

export async function listEscalations(
  orgId: string,
  filters: { status?: Escalation['status'] | undefined },
): Promise<Escalation[]> {
  const { rows } = await pool.query<Escalation>(
    `SELECT ${ESCALATION_COLUMNS} FROM escalations
     WHERE org_id = $1 AND ($2::text IS NULL OR status = $2)
     ORDER BY created_at DESC
     LIMIT 200`,
    [orgId, filters.status ?? null],
  );
  return rows;
}
