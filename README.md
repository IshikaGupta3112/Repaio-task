# AI Customer Support Agent

A multi-tenant backend where organizations upload their knowledge base (PDF/TXT) and their customers chat
with an AI support agent. For each message the agent decides what to do: answer directly, search the
knowledge base (with citations), call backend tools (customer details, order status, support tickets),
ask a clarifying question, or escalate to a human.

- **Live demo:** https://repaio-task-production.up.railway.app (web console; the API is under `/v1`)
- **API reference:** [docs/API.md](docs/API.md)
- **Demo guide:** [docs/DEMO.md](docs/DEMO.md)

**Stack:** Node.js 24, TypeScript, Express 5, Zod, PostgreSQL + pgvector, Redis + BullMQ, OpenAI, Vitest.
The agent loop, RAG and memory are written by hand (no LangChain).

## Features

**Required**
- Organizations with API keys; knowledge bases with PDF/TXT upload, preview, replacement, deletion and re-indexing
- Background processing with BullMQ: extract → chunk → embed → store in pgvector, with status tracking and retries
- RAG answers with citations to the real document (and page for PDFs)
- Chat API with conversation history, multiple conversations per customer and follow-up questions
- Long-conversation memory (rolling summary + recent messages)
- Tool calling: `search_knowledge_base`, `get_customer_details`, `get_order_status`, `create_support_ticket`,
  `escalate_to_human`
- Strict data isolation between organizations
- Sample documents and mock customers/orders (`npm run seed`)

**Bonus**
- Hybrid search (vector + keyword) with an LLM relevance check, and a retrieval evaluation script
- Streaming responses (Server-Sent Events)
- Prompt-injection protection
- Versioned prompts per organization (with rollback)
- Duplicate-action prevention and safe client retries
- Structured outputs validated with Zod
- Token and cost tracking, execution traces, rate limiting, embedding cache
- Docker setup, web console, 89 tests, live deployment

## Architecture

```text
 Client ──x-api-key──►  API (Express)
                         auth → rate limit → routes ──► Postgres + pgvector
                         chat: prompt + memory → agent loop ──► OpenAI
                                                  └─ tools: search / orders / tickets / escalate
                         upload: save file, queue job ──► Redis (BullMQ)
                                                              │
                        Worker (BullMQ) ◄─────────────────────┘
                         extract text → chunk → embed → save chunks, mark "ready"
```

The API and the worker are separate processes. Uploaded files are stored in Postgres, so the worker
doesn't need the API's disk.

## Getting started

**You need:** Node.js 24+, Docker (Docker Desktop or Colima), an OpenAI API key.

```bash
# 1. Install dependencies
npm install

# 2. Configure: copy the example, then fill in OPENAI_API_KEY and ADMIN_API_KEY
cp .env.example .env
#    generate an admin key with:
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

# 3. Start Postgres (with pgvector) and Redis
docker compose up -d

# 4. Create the tables
npm run db:migrate

# 5. Start the API and the worker (two terminals)
npm run dev
npm run dev:worker

# 6. Load demo data: 2 organizations, documents, customers, orders
npm run seed          # prints the API keys (also saved to seed-output.json)

# 7. Optional: chat in the terminal
npm run chat                              # as an anonymous visitor
npm run chat -- jane.cooper@example.com   # as a signed-in customer
```

### Using the web console

Open http://localhost:3000.

1. **Admin:** enter your `ADMIN_API_KEY`, create an organization and copy its API key (it is shown only once).
2. **Knowledge base:** enter the organization's API key, create a knowledge base and drop in PDF/TXT files
   (for example from `samples/knowledge-base/acme-home/`). Wait until they show `ready`.
3. **Chat:** pick who to chat as (anonymous visitor or a customer), click **New conversation** and ask
   something like "Where is my order ORD-1001?" or "How do returns work?".

An organization created in the console has no customers yet. To add the demo customers and orders:
`npm run seed:customers -- <organization-slug>`.

### Other ways to run it

```bash
# Production build (what the deployment runs)
npm run build
npm start              # API
npm run start:worker   # worker

# Everything in Docker (API, worker and migrations too)
docker compose --profile app up -d --build
NODE_ENV=production npm run seed   # demo data; must match the containers' NODE_ENV
```

### Tests

```bash
npm test             # 89 unit + integration tests (needs `docker compose up`)
npm run typecheck
npm run eval:retrieval   # retrieval quality on the seeded data (uses OpenAI)
```

Integration tests use real Postgres and Redis (a separate test database, created automatically) with a
fake LLM, so they are fast, free and repeatable.

## Project structure

```text
src/
  server.ts, worker.ts   Entry points: API and background worker
  app.ts                 Express app setup
  config/env.ts          Environment variables, validated at startup
  middleware/            API-key auth, rate limiting, error handling
  modules/               One folder per feature: routes (HTTP) and repo (SQL)
  ingestion/             Worker pipeline: extract text, chunk, embed, retries
  retrieval/             Hybrid search and relevance check
  agent/                 Agent loop, system prompt, memory, citations
    tools/               The five tools
  llm/                   OpenAI chat and embeddings
  queue/                 BullMQ queue
  db/                    Postgres connection and transactions
  lib/                   Logger, errors, Redis, API-key hashing, locks
migrations/              SQL migrations
tests/                   Unit and integration tests
scripts/                 Seed, terminal chat, retrieval evaluation
samples/                 Demo documents, mock customers/orders
public/                  Web console
docs/                    API reference, demo guide
```

## Database schema

The schema is defined by the SQL migrations in [`migrations/`](migrations) (commented, run with `npm run db:migrate`):

| Migration | Tables |
|---|---|
| `init-tenancy` | `organizations`, `api_keys` |
| `knowledge-base` | `knowledge_bases`, `documents`, `document_files`, `document_chunks` (text + vector embedding) |
| `support-agent` | `customers`, `orders`, `conversations`, `messages`, `tool_executions`, `support_tickets`, `escalations`, `prompt_versions` |
| `ticket-contact-email` | adds `contact_email` to `support_tickets` |

All data belongs to an organization: the tables carry `org_id`, and deleting an organization deletes all of its data.

## How it works

### Data isolation between organizations
- Every request carries an organization API key (`x-api-key`). Only a hash of the key is stored.
- The organization always comes from the key, never from the request body, and every query filters on it.
  Another organization's data returns `404`.
- The database enforces it too: child rows reference their parent together with `org_id`, so data can't
  be linked across organizations even by a bug.

### Uploading documents
- Upload returns immediately (`202`, status `pending`); the worker extracts the text, splits it into chunks
  (~500 tokens), creates embeddings and saves them. Status: `pending` → `processing` → `ready` / `failed`.
- The same file twice is rejected. A file with an existing name can replace the old one; the old version keeps
  answering until the new one is ready.
- Failed jobs retry with backoff, and old chunks are replaced in one transaction, so retries never create duplicates.

### Finding answers (RAG)
- Search combines vector search (meaning) and keyword search (exact words), merged by rank.
- The LLM then checks which results actually answer the question; if none do, the agent says it doesn't know
  instead of guessing.
- Answers cite sources as `[1]`, `[2]`; the server links them to the real documents and removes made-up ones.

Retrieval evaluation on 18 test questions (`npm run eval:retrieval`):

| Mode | Right document first | In top 5 |
|---|---|---|
| Vector only | 94% | 94% |
| Keyword only | 89% | 100% |
| Hybrid | 94% | 100% |
| Hybrid + relevance check (used by the agent) | 100% | 100% |

### The agent and its tools
- The model gets the conversation and the list of tools, and decides which tool to call (if any). Our code runs
  the tool and sends back the result, for up to 5 rounds, then the model answers.
- Tools get the organization and customer from the server, never from the model, so a customer can only see
  their own orders. Anonymous visitors must confirm the order's email.
- Tool errors are returned to the model as readable errors, so it can fix the input or offer help instead of crashing.

| Tool | What it does |
|---|---|
| `search_knowledge_base` | Searches the organization's documents |
| `get_customer_details` | The signed-in customer's profile and recent orders |
| `get_order_status` | Status, items and tracking of an order |
| `create_support_ticket` | Opens a ticket (one open ticket per topic per conversation) |
| `escalate_to_human` | Hands the conversation to a human (once per conversation) |

### Memory
All messages are stored. Each turn sends the recent messages plus a running summary of older ones, so long
conversations stay within the prompt size without forgetting facts like order numbers.

### Safety and reliability
- **No duplicate actions:** retried messages (same `clientMessageId`) return the saved answer; one message at a
  time per conversation; database rules block duplicate tickets and escalations.
- **Prompt injection:** tools can't be tricked into reading other customers' data; suspicious messages are flagged.
- **Errors:** clear error codes, LLM failures don't lose the user's message, Redis outages don't block requests.
- **Tracking:** every reply stores the model, tokens, cost and a step-by-step trace; `GET /v1/usage` sums it up.

## Deployment

The live demo runs on Railway with four services: Postgres with pgvector, Redis, the API and the worker
(same code, start command `node dist/worker.js`). Migrations run before each API deploy (`npm run db:migrate`).
