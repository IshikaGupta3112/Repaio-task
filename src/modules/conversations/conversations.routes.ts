import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { getOrg } from '../../middleware/auth.js';
import { findCustomerByEmail, getCustomer } from '../customers/customers.repo.js';
import { getKnowledgeBase } from '../knowledge-bases/knowledge-bases.repo.js';
import { prepareTurn, runTurn } from './chat.service.js';
import {
  createConversation,
  getConversation,
  listConversations,
  listMessages,
  listToolExecutions,
  setConversationStatus,
} from './conversations.repo.js';

const createConversationBody = z
  .object({
    // Identify the customer (your backend knows who is signed in). Omit both for an anonymous visitor.
    customerId: z.uuid().optional(),
    customerEmail: z.email().optional(),
    knowledgeBaseId: z.uuid().optional(), // limit search to one knowledge base
    title: z.string().trim().max(200).optional(),
  })
  .refine((body) => !(body.customerId && body.customerEmail), {
    message: 'Send customerId or customerEmail, not both',
  });

const listConversationsQuery = z.object({
  customerId: z.uuid().optional(),
  customerEmail: z.email().optional(),
  status: z.enum(['active', 'escalated', 'closed']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const conversationParams = z.object({ conversationId: z.uuid() });

const MAX_MESSAGE_LENGTH = 4000;

const sendMessageBody = z.object({
  content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH, 'Messages can be up to 4,000 characters'),
  // Optional client-generated id (e.g. a UUID). Resending the same id returns the original
  // answer instead of processing the message twice.
  clientMessageId: z.string().trim().min(1).max(100).optional(),
});

const sendMessageQuery = z.object({
  stream: z.enum(['true', 'false']).optional(),
});

export function createConversationsRouter(deps: AppDeps, chatRateLimit: RequestHandler) {
  const router = Router();

  router.post('/conversations', async (req, res) => {
    const body = createConversationBody.parse(req.body);
    const orgId = getOrg(req).id;

    let customerId: string | null = null;
    if (body.customerId || body.customerEmail) {
      const customer = body.customerId
        ? await getCustomer(orgId, body.customerId)
        : await findCustomerByEmail(orgId, body.customerEmail!);
      if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
      customerId = customer.id;
    }

    if (body.knowledgeBaseId && !(await getKnowledgeBase(orgId, body.knowledgeBaseId))) {
      throw new AppError(404, 'KNOWLEDGE_BASE_NOT_FOUND', 'Knowledge base not found');
    }

    const conversation = await createConversation(orgId, {
      customerId,
      knowledgeBaseId: body.knowledgeBaseId ?? null,
      title: body.title ?? null,
    });
    res.status(201).json({ data: conversation });
  });

  // A customer can have many conversations: filter by customerId or customerEmail.
  router.get('/conversations', async (req, res) => {
    const query = listConversationsQuery.parse(req.query);
    const orgId = getOrg(req).id;

    let customerId = query.customerId;
    if (query.customerEmail) {
      const customer = await findCustomerByEmail(orgId, query.customerEmail);
      if (!customer) {
        res.json({ data: [] });
        return;
      }
      customerId = customer.id;
    }

    res.json({ data: await listConversations(orgId, { customerId, status: query.status, limit: query.limit }) });
  });

  router.get('/conversations/:conversationId', async (req, res) => {
    const { conversationId } = conversationParams.parse(req.params);
    res.json({ data: await requireConversation(getOrg(req).id, conversationId) });
  });

  router.get('/conversations/:conversationId/messages', async (req, res) => {
    const { conversationId } = conversationParams.parse(req.params);
    const orgId = getOrg(req).id;
    await requireConversation(orgId, conversationId);
    res.json({ data: await listMessages(orgId, conversationId, 500) });
  });

  // Execution trace: every tool the agent ran in this conversation, with arguments and results.
  router.get('/conversations/:conversationId/tool-executions', async (req, res) => {
    const { conversationId } = conversationParams.parse(req.params);
    const orgId = getOrg(req).id;
    await requireConversation(orgId, conversationId);
    res.json({ data: await listToolExecutions(orgId, conversationId) });
  });

  router.post('/conversations/:conversationId/close', async (req, res) => {
    const { conversationId } = conversationParams.parse(req.params);
    const conversation = await setConversationStatus(getOrg(req).id, conversationId, 'closed');
    if (!conversation) throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    res.json({ data: conversation });
  });

  // Send a customer message and get the assistant's answer.
  // Add ?stream=true to receive the answer as Server-Sent Events while it's being generated.
  router.post('/conversations/:conversationId/messages', chatRateLimit, async (req, res) => {
    const { conversationId } = conversationParams.parse(req.params);
    const body = sendMessageBody.parse(req.body);
    const stream = sendMessageQuery.parse(req.query).stream === 'true';
    const org = getOrg(req);

    const prepared = await prepareTurn(org.id, conversationId, body.content, body.clientMessageId ?? null);

    if (!stream) {
      const result =
        prepared.kind === 'replay' ? prepared.result : await runTurn(deps, org, prepared.turn, req.log);
      res.json({ data: result });
      return;
    }

    const send = openEventStream(res);
    if (prepared.kind === 'replay') {
      send('done', prepared.result);
      res.end();
      return;
    }

    try {
      const result = await runTurn(deps, org, prepared.turn, req.log, (event) => {
        if (event.type === 'delta') send('delta', { text: event.text });
        else send(event.type, event);
      });
      send('done', result);
    } catch (err) {
      // Headers are already sent, so errors go out as an event instead of an HTTP status.
      const error =
        err instanceof AppError
          ? { code: err.code, message: err.message }
          : { code: 'INTERNAL_ERROR', message: 'Something went wrong' };
      send('error', error);
    }
    res.end();
  });

  return router;
}

async function requireConversation(orgId: string, conversationId: string) {
  const conversation = await getConversation(orgId, conversationId);
  if (!conversation) throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
  return conversation;
}

// Server-Sent Events: one long HTTP response where the server writes "event: x\ndata: {...}\n\n"
// blocks as things happen. Simpler than WebSockets and works with plain HTTP and curl.
function openEventStream(res: Response) {
  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tell proxies like nginx not to buffer the stream
  });
  res.flushHeaders();
  return (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}
