-- Up Migration

-- Versioned agent instructions per organization ("prompt management").
-- Saving new instructions creates a new version; exactly one version can be active.
CREATE TABLE prompt_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  version       integer NOT NULL,                  -- 1, 2, 3... per organization
  agent_name    text NOT NULL,                     -- e.g. "Ava"
  instructions  text NOT NULL,                     -- persona, tone and business rules
  is_active     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, version)
);

-- At most one active version per organization (a "partial" unique index: only rows WHERE is_active count).
CREATE UNIQUE INDEX prompt_versions_one_active_idx ON prompt_versions(org_id) WHERE is_active;

-- Mock customer data used by the agent's tools.
CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       text NOT NULL,                       -- stored lowercase
  phone       text,
  plan        text NOT NULL DEFAULT 'standard',    -- e.g. standard / premium
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email),
  UNIQUE (id, org_id)
);

-- Mock orders. An order always belongs to a customer of the same organization.
CREATE TABLE orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL,
  customer_id         uuid NOT NULL,
  order_number        text NOT NULL,               -- what customers see, e.g. "ORD-1001"
  status              text NOT NULL
                      CHECK (status IN ('processing', 'shipped', 'delivered', 'cancelled', 'returned')),
  items               jsonb NOT NULL DEFAULT '[]', -- [{ "name": "...", "quantity": 1, "priceCents": 1999 }]
  total_cents         integer NOT NULL,
  currency            text NOT NULL DEFAULT 'USD',
  carrier             text,
  tracking_number     text,
  estimated_delivery  date,
  placed_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (customer_id, org_id) REFERENCES customers(id, org_id) ON DELETE CASCADE,
  UNIQUE (org_id, order_number)
);

CREATE INDEX orders_customer_idx ON orders(customer_id);

-- A chat thread. A customer can have many conversations.
CREATE TABLE conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id           uuid,                      -- null = anonymous visitor
  knowledge_base_id     uuid,                      -- null = search all of the org's knowledge bases
  title                 text,
  status                text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'escalated', 'closed')),
  summary               text,                      -- rolling summary of older messages (long-chat memory)
  summarized_until_seq  bigint NOT NULL DEFAULT 0, -- messages with seq <= this are covered by the summary
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (customer_id, org_id) REFERENCES customers(id, org_id) ON DELETE CASCADE,
  -- If the knowledge base is deleted, keep the conversation and just clear knowledge_base_id.
  FOREIGN KEY (knowledge_base_id, org_id) REFERENCES knowledge_bases(id, org_id) ON DELETE SET NULL (knowledge_base_id),
  UNIQUE (id, org_id)
);

CREATE INDEX conversations_org_customer_idx ON conversations(org_id, customer_id);

CREATE TRIGGER conversations_updated_at BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Messages of a conversation: what the customer said and what the assistant answered.
CREATE TABLE messages (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                bigint GENERATED ALWAYS AS IDENTITY, -- always increasing: a reliable order
  org_id             uuid NOT NULL,
  conversation_id    uuid NOT NULL,
  role               text NOT NULL CHECK (role IN ('user', 'assistant')),
  content            text NOT NULL,
  client_message_id  text,                         -- sent by the client so a retried request isn't processed twice
  in_reply_to        uuid REFERENCES messages(id) ON DELETE CASCADE, -- assistant message -> the user message it answers
  citations          jsonb NOT NULL DEFAULT '[]',  -- document references for the answer
  model              text,                         -- LLM usage, for token and cost tracking
  prompt_tokens      integer,
  completion_tokens  integer,
  cost_usd           numeric(12, 6),
  metadata           jsonb NOT NULL DEFAULT '{}',  -- trace: tools used, timings, prompt version
  created_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, org_id) REFERENCES conversations(id, org_id) ON DELETE CASCADE,
  UNIQUE (conversation_id, client_message_id)
);

CREATE INDEX messages_conversation_seq_idx ON messages(conversation_id, seq);
CREATE INDEX messages_org_created_idx ON messages(org_id, created_at);

-- Audit log of every tool the agent ran: arguments, result, success or failure, duration.
CREATE TABLE tool_executions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  message_id       uuid REFERENCES messages(id) ON DELETE SET NULL, -- the user message that led to it
  tool_name        text NOT NULL,
  arguments        jsonb,
  result           jsonb,
  status           text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error            text,
  duration_ms      integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, org_id) REFERENCES conversations(id, org_id) ON DELETE CASCADE
);

CREATE INDEX tool_executions_conversation_idx ON tool_executions(conversation_id, created_at);

-- Tickets created by the create_support_ticket tool.
CREATE TABLE support_tickets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  customer_id      uuid,
  ticket_number    text NOT NULL,                  -- shown to the customer, e.g. "TCK-7KQ2MX"
  subject          text NOT NULL,
  description      text NOT NULL,
  category         text NOT NULL CHECK (category IN ('order', 'billing', 'technical', 'account', 'product', 'other')),
  priority         text NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, org_id) REFERENCES conversations(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id, org_id) REFERENCES customers(id, org_id) ON DELETE SET NULL (customer_id),
  UNIQUE (org_id, ticket_number)
);

-- Duplicate-action guard: one OPEN ticket per category per conversation. If the agent tries to
-- open the same kind of ticket again, the insert does nothing and we return the existing ticket.
CREATE UNIQUE INDEX support_tickets_one_open_per_category_idx
  ON support_tickets(conversation_id, category) WHERE status = 'open';

CREATE TRIGGER support_tickets_updated_at BEFORE UPDATE ON support_tickets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Hand-offs to a human agent, created by the escalate_to_human tool.
CREATE TABLE escalations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  reason           text NOT NULL,
  priority         text NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'assigned', 'resolved')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, org_id) REFERENCES conversations(id, org_id) ON DELETE CASCADE
);

-- Duplicate-action guard: at most one unresolved escalation per conversation.
CREATE UNIQUE INDEX escalations_one_open_per_conversation_idx
  ON escalations(conversation_id) WHERE status <> 'resolved';

-- Down Migration

DROP TABLE IF EXISTS escalations;
DROP TABLE IF EXISTS support_tickets;
DROP TABLE IF EXISTS tool_executions;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS conversations;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS customers;
DROP TABLE IF EXISTS prompt_versions;
