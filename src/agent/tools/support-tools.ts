import { z } from 'zod';
import { createTicketOnce, escalateOnce } from '../../modules/support/support.repo.js';
import { defineTool, ToolError } from './tool.js';

const priority = z.enum(['low', 'medium', 'high', 'urgent']);

export const createSupportTicket = defineTool({
  name: 'create_support_ticket',
  description:
    'Create a support ticket so the support team follows up later (e.g. damaged or missing item, refund or ' +
    'replacement request, billing problem, bug report). Only create one once you understand the problem; ask ' +
    'clarifying questions first if details are missing. If the customer is NOT signed in, first ask for an email ' +
    'address where the team can reply and pass it as contactEmail. If an open ticket for the same kind of issue ' +
    'already exists in this conversation, the existing ticket is returned instead of a duplicate.',
  parameters: z.object({
    subject: z.string().trim().min(5).max(200).describe('Short summary, e.g. "Damaged blender in order ORD-1002"'),
    description: z.string().trim().min(10).max(2000).describe('What happened, with order numbers and what the customer wants'),
    category: z.enum(['order', 'billing', 'technical', 'account', 'product', 'other']),
    priority: priority.default('medium').describe('urgent only for safety, legal or security issues'),
    contactEmail: z.email().optional().describe('Only for customers who are NOT signed in: the email where the team can reply'),
  }),
  async run({ contactEmail, ...args }, ctx) {
    // Signed-in customers: always their account email (from our server, not from the model).
    // Anonymous visitors: they must give one, otherwise nobody can follow up after they leave.
    const email = ctx.customer?.email ?? contactEmail?.trim().toLowerCase();
    if (!email) {
      throw new ToolError(
        'CONTACT_EMAIL_REQUIRED',
        'The customer is not signed in. Ask for an email address where our team can reply, then call again with contactEmail.',
      );
    }

    const { ticket, created } = await createTicketOnce({
      orgId: ctx.orgId,
      conversationId: ctx.conversation.id,
      customerId: ctx.customer?.id ?? null,
      contactEmail: email,
      ...args,
    });

    return {
      ticketNumber: ticket.ticketNumber,
      status: ticket.status,
      category: ticket.category,
      priority: ticket.priority,
      contactEmail: ticket.contactEmail,
      alreadyExisted: !created,
      note: created
        ? 'Ticket created. Give the customer the ticket number.'
        : 'An open ticket for this issue already exists; no new ticket was created. Share the existing ticket number.',
    };
  },
});

// Hidden from the model once the conversation is already escalated (dynamic tool selection),
// and idempotent in the database as a second line of defense.
export const escalateToHuman = defineTool({
  name: 'escalate_to_human',
  description:
    'Hand the conversation to a human support agent. Use when the customer asks for a human, is very upset, ' +
    'the issue is sensitive (legal threats, safety, fraud, account security), or you cannot resolve it after trying. ' +
    'Do not use for questions you can answer.',
  parameters: z.object({
    reason: z.string().trim().min(5).max(500).describe('Why a human is needed, with key facts for the human agent'),
    priority: priority.default('medium'),
  }),
  isAvailable: (ctx) => ctx.conversation.status !== 'escalated',
  async run({ reason, priority }, ctx) {
    const { escalation, created } = await escalateOnce({
      orgId: ctx.orgId,
      conversationId: ctx.conversation.id,
      reason,
      priority,
    });
    ctx.conversation.status = 'escalated';

    return {
      escalated: true,
      alreadyEscalated: !created,
      priority: escalation.priority,
      note: 'A human support agent has been notified and will reply in this conversation. Tell the customer this; do not promise a specific response time.',
    };
  },
});
