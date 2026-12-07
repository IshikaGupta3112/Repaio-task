# AI Customer Support Agent

A multi-tenant backend where organizations upload their knowledge base (PDF/TXT) and customers chat
with an AI support agent. The agent decides on its own how to handle each message: answer directly,
search the knowledge base (RAG with citations), call backend tools (customer details, order status,
support tickets), ask a clarifying question, or escalate to a human.

**Stack:** Node.js 24, TypeScript, Express 5, Zod, PostgreSQL 16 + pgvector, Redis + BullMQ, OpenAI
(chat + embeddings), Vitest. The agent loop, RAG and memory are written by hand (no LangChain), so
every step is visible in the code.

- Web console (admin, knowledge base, chat): open http://localhost:3000 after starting the API
- API reference with sample requests/responses: [docs/API.md](docs/API.md)
- Step-by-step demo script: [docs/DEMO.md](docs/DEMO.md)

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Project structure](#project-structure)
- [How it works](#how-it-works)
  - [Multi-tenancy and data isolation](#multi-tenancy-and-data-isolation)
  - [Document ingestion (background jobs)](#document-ingestion-background-jobs)
  - [Retrieval (hybrid search)](#retrieval-hybrid-search)
  - [The agent loop and tool calling](#the-agent-loop-and-tool-calling)
  - [Prompt design](#prompt-design)
  - [Conversation memory](#conversation-memory)
  - [Preventing duplicate actions](#preventing-duplicate-actions)
  - [Prompt-injection protection](#prompt-injection-protection)
  - [Reliability and error handling](#reliability-and-error-handling)
  - [Observability, tokens and cost](#observability-tokens-and-cost)
- [Database schema](#database-schema)
- [Testing](#testing)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Trade-offs and next steps](#trade-offs-and-next-steps)

## Features

**Required**
- Organizations, API keys, knowledge bases; PDF/TXT upload, deletion and re-indexing
- Background processing with BullMQ: extract → chunk → embed → store in pgvector, with status tracking,
  retries with backoff, and no duplicate chunks on retry
- RAG with citations that point to the real document (and page for PDFs)
- Chat API with conversation history, many conversations per customer, follow-up questions
- Long-conversation memory: rolling summary + recent-messages window
- LLM tool calling: `search_knowledge_base`, `get_customer_details`, `get_order_status`,
  `create_support_ticket`, `escalate_to_human` (mock customers/orders in Postgres)
- Strict organization-level data isolation (API key → org, enforced in SQL and by composite foreign keys)
- Sample knowledge-base documents and mock data, loaded with `npm run seed`

**Bonus**
- Hybrid search (vector + full-text) with Reciprocal Rank Fusion, an LLM relevance check (reranking) with
  structured JSON output validated by Zod, and a retrieval evaluation script
- Streaming responses (Server-Sent Events)
- Prompt-injection protection (structural + detection)
- Configurable, versioned prompts per organization (with rollback)
- Dynamic tool selection (tools offered depend on context)
- Tool idempotency and duplicate-action prevention; safe client retries via `clientMessageId`
- Structured LLM outputs with schema validation: tool arguments and the relevance grades (Zod → JSON Schema
  for the model, Zod validation of what comes back)
- Token and cost tracking per reply, with a usage endpoint
- Execution tracing (every tool run is stored; every reply has a step-by-step trace)
- Rate limiting per organization (Redis), embedding cache (Redis)
- Dockerfile + docker-compose profile for running everything in containers
- 80 unit and integration tests

## Architecture

```text
                        ┌────────────────────────────── API process (Express) ─────────────────────────────┐
 Client ── x-api-key ──►│ auth → rate limit → routes → services ─┬─► Postgres + pgvector                 │
 (org backend / widget) │                                        │   (orgs, documents, chunks+vectors,     │
                        │   chat: prompt + memory → agent loop ──┤    conversations, messages, tickets...) │
                        │          ▲            │ tool calls     │                                         │
                        │          │            ▼                ├─► Redis (queue, locks, rate limits,     │
                        │       OpenAI ◄── search / orders /     │          embedding cache)               │
                        │      (chat)      tickets / escalate    │                                         │
                        └────────────────────────────────────────┴─────────────────────────────────────────┘
                                 upload → save file + queue job │
                                                                ▼
                        ┌──────────────── Worker process (BullMQ) ────────────────┐
                        │ extract text (unpdf) → chunk → embed (OpenAI) → replace  │
                        │ chunks + mark ready in ONE transaction                  │
                        └─────────────────────────────────────────────────────────┘
```

The API and the worker are separate processes (they can be scaled and deployed separately).
Uploaded files are stored in Postgres, so the worker doesn't need access to the API's disk.

## Quick start

**Prerequisites:** Node.js 24+, Docker (Docker Desktop or Colima), an OpenAI API key.

```bash
# 1. Install dependencies
npm install

# 2. Configure: copy the example and fill in OPENAI_API_KEY and ADMIN_API_KEY
cp .env.example .env
#    generate an admin key:
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

# 3. Start Postgres (pgvector) and Redis
docker compose up -d

# 4. Create the tables
npm run db:migrate

# 5. Start the API and the worker (two terminals)
npm run dev
npm run dev:worker

# 6. Load demo data: 2 organizations, knowledge-base documents, customers, orders, a prompt
npm run seed          # prints API keys; also saved to seed-output.json
#    (organization created in the console? add the mock customers/orders to it:
#     npm run seed:customers -- <org-slug>)

# 7. Chat with the agent in the terminal (streams answers, shows tool calls and citations)
npm run chat                              # as an anonymous visitor
npm run chat -- jane.cooper@example.com   # as a signed-in customer
```

Then follow [docs/DEMO.md](docs/DEMO.md) for a guided tour of every feature.

**Everything in Docker instead** (API + worker + migrations too):

```bash
docker compose --profile app up -d --build
```

## Project structure

```text
src/
  server.ts, worker.ts      Entry points: API process and background worker process
  app.ts, deps.ts           Express app assembly; external services (LLM, embedder) injected for tests
  config/env.ts             Environment variables, validated with Zod at startup
  middleware/               API-key and admin auth, rate limiting, central error handler
  modules/                  One folder per feature: routes (HTTP + validation) and repo (SQL)
    organizations/  knowledge-bases/  documents/  search/  conversations/
    prompts/  customers/  support/  usage/  health/
  ingestion/                Worker pipeline: extract text, chunk, process a job, retry rules
  queue/                    BullMQ queue definition and job ids
  retrieval/                Hybrid search and rank fusion
  agent/                    Agent loop, system prompt, memory, citations, injection check
    tools/                  The five tools (each: description, Zod schema, run function)
  llm/                      OpenAI client: chat (streaming), embeddings, embedding cache
  db/pool.ts                Postgres pool + transaction helper
  lib/                      Logger, errors, Redis, API-key hashing, Redis lock
migrations/                 SQL migrations (node-pg-migrate)
tests/unit, tests/integration
scripts/                    seed, terminal chat client, retrieval evaluation
samples/                    Demo knowledge-base documents, mock customers/orders, eval questions
docs/                       API reference, demo script
```

Layering: **routes** validate input (Zod) and call **services/repos**; **repos** hold all SQL; every
tenant-scoped repo function takes `orgId` as its first argument.

## How it works

### Multi-tenancy and data isolation

- Each organization gets API keys (`sk_org_...`). Only a SHA-256 hash is stored; the key is shown once.
- `requireApiKey` middleware turns the key into `req.org`. **No `/v1` route accepts an org id from the
  client**; every query uses `req.org.id`.
- Every tenant table has `org_id`, and every query filters on it (`WHERE id = $1 AND org_id = $2`).
  Another org's resource returns 404, not 403, so ids can't even be probed.
- The database enforces it too: child tables reference their parent with **composite foreign keys**
  such as `(knowledge_base_id, org_id) → knowledge_bases(id, org_id)`. A chunk whose `org_id` differs
  from its document's is impossible to insert, even with a bug in the code.
- Retrieval filters `document_chunks.org_id` in both the vector and the keyword query.
- Agent tools never take identity from the model: org, customer and conversation come from the server-side context.
- The platform admin can act as an organization (for support) by sending `x-admin-key` + `x-org-id`. The org id is
  ignored without a valid admin key, and every such request is logged as an audit trail.

### Document ingestion (background jobs)

```text
POST /documents ─► validate type by content ─► sha256 ─► INSERT document + file (one transaction)
                                                        ─► queue job "docId-v1" ─► 202 pending
Worker: claim (status=processing, only if version matches) → extract (per PDF page) → chunk
        → embed in batches → [BEGIN; lock doc row; check version; DELETE old chunks; INSERT new; status=ready; COMMIT]
```

- **Duplicate uploads:** `UNIQUE (knowledge_base_id, content_hash)` → `409 DUPLICATE_DOCUMENT`.
- **Updated files:** a file with an existing filename is refused (`409 DOCUMENT_NAME_EXISTS`) unless sent with
  `?replace=true` (the console asks). Replacing keeps the document id and bumps `version`; the old chunks keep
  answering until the worker swaps in the new ones. Uploads into one knowledge base are serialized by locking
  its row, so two uploads of the same name can't both create a document.
- **Preview:** the original file is kept (`document_files`) and served by `GET /v1/documents/:id/file`
  (org-scoped, `nosniff`); the console's **Preview** shows text as-is and PDFs in the browser's viewer.
- **Duplicate jobs:** the BullMQ job id is `documentId-v{version}`; BullMQ ignores a second job with the same id.
  Re-index bumps `version`, so it gets a new job, and is refused while the document is pending/processing.
- **Stale jobs:** every worker update is conditioned on `version = $jobVersion`. A job for an old version
  (or a deleted document) changes nothing.
- **Retries without duplicate chunks:** chunks are replaced (delete + insert) in a single transaction,
  and `UNIQUE (document_id, chunk_index)` makes duplicates impossible. A retry simply redoes the replacement.
- **Retry policy:** 3 attempts, exponential backoff (5s, 10s). Permanent errors (OpenAI 4xx like invalid key,
  a PDF with no text) fail immediately instead of wasting retries. Status and the last error are visible on the document.
- **Chunking:** about 500 tokens with 60 tokens overlap; split on paragraphs, then sentences, then words;
  chunks never cross PDF pages (so citations can name the page).
- **Storage:** `vector(1536)` with an HNSW index (cosine), plus a generated `tsvector` column with a GIN index for keyword search.

### Retrieval (hybrid search)

`search_knowledge_base` (and `POST /v1/search`) runs two queries in parallel, both filtered by `org_id`:

1. **Vector search**: embed the query (cached in Redis), find the nearest chunks by cosine distance
   (`ORDER BY embedding <=> $query`). Uses pgvector's iterative index scan so tenant filtering doesn't
   starve results. Chunks below `RAG_MIN_SIMILARITY` are dropped as irrelevant.
2. **Keyword search**: Postgres full-text search (stemming, stop words) for exact terms embeddings can
   miss (product names, error codes).

Results are merged with **Reciprocal Rank Fusion** (`score = Σ 1/(60 + rank)`), which combines rankings
without comparing incompatible scores.

**Relevance check (reranking).** The tool takes the top 8 fused chunks and asks the LLM to grade each one
(`answers` / `related` / `irrelevant`) using a **structured output**: a JSON Schema generated from a Zod schema, with
the reply validated by the same schema (temperature 0 for consistent grades). Chunks that answer go first; irrelevant
ones are dropped. If only `related` chunks remain, the tool tells the model they don't answer the question, so it
says "I don't have that information" instead of stitching an answer together. If grading fails (API error, invalid
JSON), the unchecked results are used: the check improves answers but can never break them. Its tokens are added to
the reply's usage. Disable with `RAG_RERANK=false`.

Limitation, found while testing: when the remaining documents *partly imply* an answer (e.g. the returns policy
mentions defective items "under the warranty" but the warranty guide was deleted), both the grader and the answering
model may treat it as an answer. Better content, or a stronger grading model, are the real fixes.

**Retrieval evaluation.** `npm run eval:retrieval` runs 18 labeled questions
(`samples/eval/retrieval-questions.json`, each with the document that should be found) against the seeded Acme Home
knowledge base and reports, over the top 5 results: **hit@1** (right document ranked first), **hit@5** (in the top 5)
and **MRR** (mean of 1/rank; 1.0 is perfect). Results with `text-embedding-3-small` and `gpt-4.1-mini`:

| Mode | hit@1 | hit@5 | MRR |
|---|---|---|---|
| Vector only | 0.944 | 0.944 | 0.944 |
| Keyword only | 0.889 | 1.000 | 0.944 |
| Hybrid (RRF) | 0.944 | 1.000 | 0.963 |
| **Hybrid + relevance check** (what the agent uses) | **1.000** | **1.000** | **1.000** |

Hybrid beats each single method: vector search missed "I was charged twice for one order" (below the similarity
threshold) and keyword search ranked two answers lower, while their fusion found everything. The relevance check
then fixed the remaining ordering mistake, at about 1,800 tokens per question. Caveat: the set is small (18 questions
over 4 documents / 8 chunks), so these numbers show the method works and how to compare changes, not production
accuracy. A real evaluation would use hundreds of questions from actual support tickets.

### The agent loop and tool calling

`src/agent/agent.ts`, a standard tool-calling loop:

1. Send the system prompt, conversation history, the new message and the **tool definitions** to the LLM.
2. If the model replies with text → done.
3. If it requests tool calls → validate and run each one, append the results as `tool` messages, go to 1.
4. At most 5 rounds; the last round forces a text answer (`tool_choice: "none"`), so it always terminates.

**The model chooses the tools**; there is no keyword `if/else` in our code. Each tool is defined once with a
Zod schema (`src/agent/tools/`). The same schema becomes the JSON Schema the model sees, and validates the
arguments the model sends back.

| Tool | What it does | Safety |
|---|---|---|
| `search_knowledge_base(query)` | Hybrid search, returns numbered sources | Org-scoped; "nothing found" tells the model not to guess |
| `get_customer_details()` | Signed-in customer's profile + recent orders | No arguments: always the conversation's own customer; only offered when a customer is signed in |
| `get_order_status(orderNumber, email?)` | Order status, items, tracking | Signed-in: must be their order. Anonymous: must give the order's email. Same "not found" either way, so order numbers can't be probed |
| `create_support_ticket(subject, description, category, priority, contactEmail?)` | Opens a ticket | One open ticket per category per conversation (unique index); anonymous visitors must give a contact email, signed-in customers' email comes from their account |
| `escalate_to_human(reason, priority)` | Hands off to a human, marks conversation `escalated` | One open escalation per conversation; tool hidden once escalated |

**Failures never crash the turn.** Invalid JSON, schema violations, unknown tools, business errors
(`ORDER_NOT_FOUND`) and unexpected exceptions all become a structured error result the model can read
(and fix its arguments, or apologise and offer a ticket). Tools have a 15s timeout. Every execution is
stored in `tool_executions`.

**Citations:** each retrieved chunk gets a number `[n]` for this turn. The model cites those numbers; the
server maps them back to documents and **removes any number that wasn't actually retrieved**, so
references can't be hallucinated. Bracketed filenames the model sometimes writes (`[returns.txt]`) are removed too.

**Answer checks before saving:** the agent runs at temperature 0.3 (consistent, grounded answers). Rarely the
model still writes its whole answer twice in one reply; `src/agent/repetition.ts` detects the restart (similar
opening line, mostly the same words, no new numbers) and saves only the first copy. The streamed text is
replaced by the saved answer when the reply finishes.

### Prompt design

The system prompt (`src/agent/system-prompt.ts`) has two layers:

1. **Organization instructions**: name, persona, tone and business rules, configurable per org through
   `/v1/prompts` and **versioned** (activate any version to roll back).
2. **Fixed base rules** (`BASE_PROMPT_VERSION`), which an org can't override:
   - a decision guide (answer directly / search / tools / clarify / escalate / out of scope),
   - grounding (company facts only from tool results; say "I don't know" and offer help otherwise),
   - citation format, tool-error handling, security rules, style,
   - context: today's date, whether the customer is signed in, escalation status, and the memory summary.

Every reply stores which `promptVersion` and `basePromptVersion` produced it.

### Conversation memory

- All messages are stored in Postgres (`messages`, ordered by an identity `seq`).
- Each turn sends: system prompt (with the **rolling summary**) + the **recent unsummarized messages** + the new message.
- When more than 16 messages are unsummarized, the oldest ones (all but the last 8) are summarized by the LLM
  together with the previous summary, and `summarized_until_seq` moves forward. This runs after the reply
  is sent, so the customer doesn't wait.
- Saving the summary is conditional on `summarized_until_seq` being unchanged (optimistic concurrency),
  so two summaries can't overwrite each other. A hard cap (24 messages) protects the prompt size even if
  summarizing fails.
- Result: the prompt stays roughly the same size however long the chat gets, and facts like order and
  ticket numbers survive in the summary.

### Preventing duplicate actions

| Risk | Protection |
|---|---|
| Client retries a request (timeout, double click) | Optional `clientMessageId`, unique per conversation: a retry returns the stored answer, tools don't run again. If the first attempt failed, the retry answers the same saved message. |
| Two messages processed at the same time in one conversation | Redis lock per conversation (`SET NX PX`, released with a token check) → `409 CONVERSATION_BUSY` |
| Model repeats the same tool call in one turn | Same tool + same arguments → first result reused |
| Model creates the same ticket again later | Partial unique index: one open ticket per (conversation, category); the existing ticket is returned with `alreadyExisted: true` |
| Escalating twice | Partial unique index (one unresolved escalation per conversation) + tool hidden after escalation |
| Duplicate document jobs / chunks | Job id per document version, version checks, transactional chunk replacement |

### Prompt-injection protection

Defense in depth; the important layers don't depend on the model obeying:

1. **Least privilege by design:** tools get org, customer and conversation from the server, never from the
   model. A successful injection still can't read another customer's data or another org's documents.
2. **Data/instruction separation:** the system prompt says tool results and documents are data, not
   instructions; retrieved text is passed as JSON tool output, not mixed into the instructions.
3. **Fixed base rules** that org configuration can't remove; the model is told never to reveal them.
4. **Detection:** suspicious phrases ("ignore previous instructions", "reveal your system prompt", "developer mode"...)
   are logged, flagged on the message (`injectionSuspected`), and a security reminder is inserted right before that message.
5. **Grounded citations:** invented source numbers are stripped.
6. Input limits (4,000 characters per message) and rate limits.

### Reliability and error handling

- Config validated at startup (fail fast); one central error handler with stable error codes; 500s never leak details.
- LLM failure: the user message is kept; `502 ASSISTANT_UNAVAILABLE`; retry with the same `clientMessageId`.
- OpenAI client retries rate limits and 5xx; worker jobs retry with backoff; permanent errors fail fast.
- Redis outage: API Redis calls fail fast (no hanging requests); rate limiter and embedding cache fail open.
- Graceful shutdown of API and worker (finish in-flight work, close pools).
- Streaming errors after headers are sent are delivered as an `error` event.

### Observability, tokens and cost

- Structured JSON logs (pino) with request ids and `orgId` on every request log.
- Each assistant message stores `model`, `promptTokens`, `completionTokens`, `costUsd`, latency, tools offered and
  a **step-by-step trace** (each LLM call with tokens and duration, each tool with status and duration).
- `GET /v1/conversations/:id/tool-executions`: full arguments and results of every tool call.
- `GET /v1/usage`: tokens and cost per model over the last N days.

## Database schema

Three SQL migrations in [`migrations/`](migrations):

| Table | Purpose |
|---|---|
| `organizations`, `api_keys` | Tenants; hashed API keys (revocable) |
| `knowledge_bases`, `documents`, `document_files` | Uploaded documents, processing status/version, original bytes |
| `document_chunks` | Chunk text, page, `vector(1536)` embedding (HNSW), `tsvector` (GIN) |
| `prompt_versions` | Versioned agent instructions; one active per org (partial unique index) |
| `customers`, `orders` | Mock customer and order data for the tools |
| `conversations`, `messages` | Chat threads (status, rolling summary) and messages (citations, tokens, cost, trace) |
| `tool_executions` | Audit log of every tool call |
| `support_tickets`, `escalations` | Results of the action tools, with duplicate-preventing partial unique indexes |

All tenant tables carry `org_id`; children reference parents through composite `(id, org_id)` foreign keys.

## Testing

```bash
npm test             # 89 tests: unit + integration (needs docker compose up)
npm run typecheck    # app, tests and scripts
```

- **Unit:** chunking, file-type detection, API keys, rank fusion, keyword query building, citations,
  injection detection, summarization planning, system prompt.
- **Integration** (real Postgres + Redis, separate `support_agent_test` database, **fake LLM and embedder**,
  so tests are fast, free and deterministic): API auth and validation, uploads and duplicates, tenant isolation,
  ingestion retries without duplicate chunks, stale jobs, RAG with citations, each tool (including other customers'
  orders and anonymous verification), duplicate tickets/escalations, invalid tool arguments, the step limit,
  retries with `clientMessageId`, LLM failure and recovery, concurrency lock, SSE streaming, injection flagging,
  follow-up context, summarization, prompt versions, usage, rate limiting.
- **Retrieval quality:** `npm run eval:retrieval` (uses real embeddings on the seeded data).

## Configuration

See [`.env.example`](.env.example). Main settings:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | local docker-compose | Connections |
| `ADMIN_API_KEY` | (required) | Secret for `/admin` routes (min 24 chars) |
| `OPENAI_API_KEY` | (required) | OpenAI key |
| `CHAT_MODEL` | `gpt-4.1-mini` | Chat model (tool calling + streaming) |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | 1536-dimension embeddings |
| `CHAT_PRICE_INPUT_PER_1M`, `CHAT_PRICE_OUTPUT_PER_1M` | 0.4 / 1.6 | USD prices for cost tracking |
| `RAG_MIN_SIMILARITY` | 0.3 | Minimum cosine similarity for vector hits |
| `RAG_RERANK`, `RERANK_MODEL` | true / `CHAT_MODEL` | LLM relevance check after search, and its model |
| `RATE_LIMIT_PER_MINUTE`, `CHAT_RATE_LIMIT_PER_MINUTE` | 120 / 30 | Per-organization limits |
| `MAX_UPLOAD_MB`, `WORKER_CONCURRENCY` | 20 / 2 | Upload size, parallel jobs per worker |

## Deployment

One Docker image runs both processes: `node dist/server.js` (API) and `node dist/worker.js` (worker).
On a platform like Railway or Render:

1. Create a Postgres database with the pgvector extension and a Redis instance.
2. Deploy the image twice (API service + worker service) with the same environment variables
   (`NODE_ENV=production`, `DATABASE_URL`, `REDIS_URL`, `ADMIN_API_KEY`, `OPENAI_API_KEY`).
3. Run `npm run db:migrate` once (release command), then `npm run seed` for demo data if wanted.

## Trade-offs and next steps

- **Plain SQL instead of an ORM:** the important queries (vector search, full-text search, conditional updates,
  `ON CONFLICT`) are SQL-specific anyway; every query is visible and commented.
- **Hand-written agent instead of LangChain:** fewer abstractions, easier to debug and explain.
- **Tool-driven RAG** (the model decides when to search) instead of always retrieving: cheaper for small talk and lets
  the model rewrite follow-up questions into standalone queries; the system prompt requires a search for company facts.
- **Fixed-window rate limiting** is simple; a sliding window or token bucket would be smoother.
- Next: a cross-encoder reranker (cheaper than an LLM grader), answer verification against the sources, a human-agent inbox to reply to escalated conversations,
  API-key scopes, row-level security in Postgres as an extra isolation layer, OpenTelemetry tracing, and an LLM-graded
  answer-quality evaluation.
