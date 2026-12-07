# API Reference

Base URL (local): `http://localhost:3000`

All request and response bodies are JSON (except file uploads and streaming).
Successful responses wrap the result in `data`; errors use one shape everywhere:

```json
{ "error": { "code": "KNOWLEDGE_BASE_NOT_FOUND", "message": "Knowledge base not found" } }
```

Validation errors (400) add `details`:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request",
    "details": [{ "path": "content", "message": "Too small: expected string to have >=1 characters" }]
  }
}
```

## Authentication

| Routes | Header | Who |
|---|---|---|
| `/admin/*` | `x-admin-key: <ADMIN_API_KEY from .env>` | Platform operator: creates organizations and API keys |
| `/v1/*` | `x-api-key: sk_org_...` | An organization (tenant). The key decides which organization's data you see. |
| `/health` | none | Load balancers / monitoring |

There is no `orgId` in any `/v1` URL or body: the organization always comes from the API key,
so one tenant cannot reach another tenant's data by changing an id.

**Platform admin acting as an organization** (support/impersonation): instead of `x-api-key`, the admin can
send `x-admin-key` together with `x-org-id: <organization id>` to any `/v1` route. `x-org-id` is ignored
unless the admin key is valid, so an organization's own key can never be used to switch tenants. Every
such request is logged as "Platform admin acting as organization" (audit trail).
Errors: `401 INVALID_ADMIN_KEY`, `400 INVALID_ORG_ID`, `404 ORGANIZATION_NOT_FOUND`.

## Rate limits

Per organization, per minute (configurable): `RATE_LIMIT_PER_MINUTE` (default 120) for all `/v1` routes,
`CHAT_RATE_LIMIT_PER_MINUTE` (default 30) for sending chat messages. Responses include
`RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers. Over the limit: `429 RATE_LIMITED` with `Retry-After`.

## Contents

1. [Health](#health)
2. [Admin: organizations and API keys](#admin-organizations-and-api-keys)
3. [Knowledge bases](#knowledge-bases)
4. [Documents](#documents)
5. [Search](#search)
6. [Conversations and chat](#conversations-and-chat)
7. [Streaming (SSE)](#streaming-sse)
8. [Prompt versions](#prompt-versions)
9. [Customers and orders (mock data)](#customers-and-orders-mock-data)
10. [Tickets and escalations](#tickets-and-escalations)
11. [Usage and cost](#usage-and-cost)
12. [Error codes](#error-codes)

---

## Health

### `GET /health`

```bash
curl http://localhost:3000/health
```

`200` when Postgres and Redis respond, `503` otherwise:

```json
{ "status": "ok", "checks": { "postgres": "up", "redis": "up" } }
```

---

## Admin: organizations and API keys

### `POST /admin/organizations`

Creates an organization and its first API key. **The key is only shown once**; we store a SHA-256 hash.

```bash
curl -X POST http://localhost:3000/admin/organizations \
  -H "x-admin-key: $ADMIN_API_KEY" -H "content-type: application/json" \
  -d '{ "name": "Acme Home", "slug": "acme-home" }'
```

`201`

```json
{
  "data": {
    "organization": { "id": "848b972c-...", "name": "Acme Home", "slug": "acme-home", "createdAt": "2026-12-04T11:06:27.512Z" },
    "apiKey": {
      "id": "0b6f...",
      "name": "default",
      "prefix": "sk_org_Jt3x9F",
      "createdAt": "2026-12-04T11:06:27.512Z",
      "key": "sk_org_Jt3x9F...full-key-shown-once..."
    }
  }
}
```

Errors: `409 SLUG_TAKEN`, `400 VALIDATION_ERROR` (slug must be lowercase letters, digits and dashes).

### `GET /admin/organizations`

Lists organizations.

### `POST /admin/organizations/:orgId/api-keys`

Creates an extra key (e.g. one per environment). Body: `{ "name": "production" }`. Response like above (`201`).
Existing keys keep working.

### `POST /admin/organizations/:orgId/api-keys/rotate`

Key rotation (e.g. after a leak): revokes **all** of the organization's current keys and issues one new key,
in a single transaction. Old keys immediately get `401 INVALID_API_KEY`.

`201`

```json
{ "data": { "apiKey": { "id": "9c1d...", "name": "rotated 2026-12-05", "prefix": "sk_org_v8hE6C", "createdAt": "...", "key": "sk_org_v8hE6C...shown-once..." }, "revokedKeys": 1 } }
```

Errors: `404 ORGANIZATION_NOT_FOUND`.

### `GET /v1/organization`

The organization the API key belongs to ("who am I").

```json
{ "data": { "id": "848b972c-...", "name": "Acme Home", "slug": "acme-home", "createdAt": "2026-12-04T11:06:27.512Z" } }
```

---

## Knowledge bases

### `POST /v1/knowledge-bases`

```bash
curl -X POST http://localhost:3000/v1/knowledge-bases \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "name": "Help Center", "description": "Shipping, returns and warranty" }'
```

`201`

```json
{
  "data": {
    "id": "3f1c...",
    "orgId": "848b972c-...",
    "name": "Help Center",
    "description": "Shipping, returns and warranty",
    "documentCount": 0,
    "createdAt": "2026-12-04T11:06:27.700Z",
    "updatedAt": "2026-12-04T11:06:27.700Z"
  }
}
```

Errors: `409 KNOWLEDGE_BASE_EXISTS` (names are unique per organization).

### `GET /v1/knowledge-bases` / `GET /v1/knowledge-bases/:knowledgeBaseId`

List, or get one (`404 KNOWLEDGE_BASE_NOT_FOUND`).

### `DELETE /v1/knowledge-bases/:knowledgeBaseId`

`204`. Also deletes its documents, files and chunks.

---

## Documents

### `POST /v1/knowledge-bases/:knowledgeBaseId/documents`

Upload one PDF or TXT file (multipart form field `file`, max `MAX_UPLOAD_MB`, default 20 MB).
The response is immediate (`202 Accepted`); a background worker extracts, chunks and embeds it.

If a document with the same filename already exists in the knowledge base, the upload is refused with
`409 DOCUMENT_NAME_EXISTS`. Send `?replace=true` to replace it instead: the existing document keeps its id,
gets the new file and `version + 1`, and is processed again. Its old chunks keep answering until the new
ones are ready, then they are swapped in one transaction, so there is never a second copy.

```bash
curl -X POST "http://localhost:3000/v1/knowledge-bases/$KB_ID/documents?replace=true" \
  -H "x-api-key: $API_KEY" \
  -F "file=@returns-and-refunds.txt"
```

```bash
curl -X POST http://localhost:3000/v1/knowledge-bases/$KB_ID/documents \
  -H "x-api-key: $API_KEY" \
  -F "file=@samples/knowledge-base/acme-home/returns-and-refunds.txt"
```

`202`

```json
{
  "data": {
    "id": "b739...",
    "orgId": "848b972c-...",
    "knowledgeBaseId": "3f1c...",
    "filename": "returns-and-refunds.txt",
    "mimeType": "text/plain",
    "sizeBytes": 2609,
    "contentHash": "5e88...",
    "status": "pending",
    "error": null,
    "version": 1,
    "chunkCount": 0,
    "processedAt": null,
    "createdAt": "2026-12-04T11:06:27.900Z",
    "updatedAt": "2026-12-04T11:06:27.900Z"
  }
}
```

Errors:

| Status | Code | When |
|---|---|---|
| 400 | `FILE_REQUIRED` / `EMPTY_FILE` | No file, or an empty file |
| 404 | `KNOWLEDGE_BASE_NOT_FOUND` | Unknown knowledge base (or another org's) |
| 409 | `DUPLICATE_DOCUMENT` | The same file content is already in this knowledge base |
| 409 | `DOCUMENT_NAME_EXISTS` | A document with this filename exists; upload with `?replace=true` to replace it |
| 413 | `FILE_TOO_LARGE` | Over the size limit |
| 415 | `UNSUPPORTED_FILE_TYPE` | Not a real PDF/TXT (checked by content, not only the extension) |
| 503 | `QUEUE_UNAVAILABLE` | Saved but Redis is down; document marked `failed`, retry with `/reindex` |

### Processing status

`pending` → `processing` → `ready` (or `failed`, with a message in `error`).
Temporary errors (network, rate limits) are retried 3 times with exponential backoff; while waiting
the status is back to `pending` with `error` like `"Attempt 1 of 3 failed: ..."`.
Permanent errors (invalid OpenAI key, PDF without text) fail immediately.

### `GET /v1/documents/:documentId`

Check the status.

```json
{ "data": { "id": "b739...", "status": "ready", "version": 1, "chunkCount": 3, "processedAt": "2026-12-04T11:06:31.020Z", "error": null, "...": "..." } }
```

### `GET /v1/knowledge-bases/:knowledgeBaseId/documents`

All documents of a knowledge base.

### `GET /v1/documents/:documentId/file`

The original uploaded file (used by the console's **Preview**). `Content-Type` is `application/pdf` or
`text/plain; charset=utf-8`, served `inline` with `X-Content-Type-Options: nosniff`. `404` for another org's document.

```bash
curl http://localhost:3000/v1/documents/$DOC_ID/file -H "x-api-key: $API_KEY" -o original.pdf
```

### `POST /v1/documents/:documentId/reindex`

Re-process a document (retry a failed one, or rebuild chunks). Bumps `version`; old chunks are
replaced atomically when the new ones are ready. `202`, or `409 DOCUMENT_BUSY` while it is `pending`/`processing`.

### `DELETE /v1/documents/:documentId`

`204`. Deletes the document, its file and its chunks; a job still in the queue for it does nothing.

### `GET /v1/documents/:documentId/chunks?limit=20&offset=0`

Inspect stored chunks (debugging retrieval).

```json
{
  "data": [
    { "id": "6a0e...", "chunkIndex": 0, "pageNumber": 1, "tokenCount": 412, "content": "Acme Home - Warranty and Product Care Guide ..." }
  ]
}
```

---

## Search

### `POST /v1/search`

The same hybrid search the agent's `search_knowledge_base` tool uses (vector + keyword, fused with
Reciprocal Rank Fusion). Only searches the calling organization's chunks.

```bash
curl -X POST http://localhost:3000/v1/search \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "query": "how long do refunds take", "limit": 3 }'
```

Body: `query` (required), `knowledgeBaseId` (optional), `limit` (1-20, default 5), `rerank` (default `false`:
also run the LLM relevance check; each result then gets `relevance`: `answers`, `related` or `unchecked`, irrelevant ones are removed).

```json
{
  "data": [
    {
      "chunkId": "c1d2...",
      "documentId": "b739...",
      "knowledgeBaseId": "3f1c...",
      "filename": "returns-and-refunds.txt",
      "pageNumber": null,
      "chunkIndex": 1,
      "content": "Refunds\nRefunds are issued to the original payment method within 5 business days ...",
      "similarity": 0.612,
      "score": 0.032787
    }
  ]
}
```

`similarity` is cosine similarity (null if the chunk matched by keyword only); `score` is the fused rank score.

---

## Conversations and chat

### `POST /v1/conversations`

Start a conversation. Identify the customer if your app knows who is signed in; omit for an anonymous visitor.

```bash
curl -X POST http://localhost:3000/v1/conversations \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "customerEmail": "jane.cooper@example.com", "title": "Order question" }'
```

Body (all optional): `customerId` or `customerEmail`, `knowledgeBaseId` (limit search to one KB), `title`.

`201`

```json
{
  "data": {
    "id": "5e17ca99-...",
    "orgId": "848b972c-...",
    "customerId": "8779b1a6-...",
    "knowledgeBaseId": null,
    "title": "Order question",
    "status": "active",
    "summary": null,
    "summarizedUntilSeq": 0,
    "createdAt": "2026-12-04T11:20:00.000Z",
    "updatedAt": "2026-12-04T11:20:00.000Z"
  }
}
```

Errors: `404 CUSTOMER_NOT_FOUND`, `404 KNOWLEDGE_BASE_NOT_FOUND`.

### `GET /v1/conversations?customerEmail=&customerId=&status=&limit=20`

A customer can have many conversations; newest first. `status`: `active`, `escalated`, `closed`.

### `GET /v1/conversations/:conversationId`

One conversation, including its rolling `summary` (long-conversation memory).

### `POST /v1/conversations/:conversationId/messages`

Send a customer message; the agent answers (possibly after searching the knowledge base and calling tools).

```bash
curl -X POST http://localhost:3000/v1/conversations/$CONV_ID/messages \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "content": "I want to return my coffee maker, how long will the refund take?", "clientMessageId": "6f1e2c1a-msg-1" }'
```

Body:

| Field | Required | Notes |
|---|---|---|
| `content` | yes | 1-4000 characters |
| `clientMessageId` | no | Any unique string from the client. Sending the same id again returns the stored answer instead of running the agent (and its tools) twice. Recommended. |

`200`

```json
{
  "data": {
    "userMessage": {
      "id": "83bc...",
      "seq": 41,
      "conversationId": "5e17ca99-...",
      "role": "user",
      "content": "I want to return my coffee maker, how long will the refund take?",
      "clientMessageId": "6f1e2c1a-msg-1",
      "inReplyTo": null,
      "citations": [],
      "model": null,
      "promptTokens": null,
      "completionTokens": null,
      "costUsd": null,
      "metadata": {},
      "createdAt": "2026-12-04T11:21:00.000Z"
    },
    "assistantMessage": {
      "id": "5b15...",
      "seq": 42,
      "role": "assistant",
      "content": "Hi Jane! You can return the coffee maker within 60 days as a Premium member, as long as it's unused and in its original packaging [1]. Once it reaches our warehouse and passes inspection, the refund goes to your original payment method within 5 business days [2]. Would you like me to help you start the return?",
      "inReplyTo": "83bc...",
      "citations": [
        { "sourceId": 1, "filename": "returns-and-refunds.txt", "pageNumber": null, "documentId": "b739...", "chunkId": "a1b2...", "snippet": "Return window\nYou can return most items within 30 days of delivery ..." },
        { "sourceId": 2, "filename": "returns-and-refunds.txt", "pageNumber": null, "documentId": "b739...", "chunkId": "c1d2...", "snippet": "Refunds\nRefunds are issued to the original payment method within 5 business days ..." }
      ],
      "model": "gpt-4.1-mini-2025-04-14",
      "promptTokens": 3120,
      "completionTokens": 96,
      "costUsd": 0.001402,
      "metadata": {
        "latencyMs": 2843,
        "promptVersion": 1,
        "basePromptVersion": "base-v4",
        "toolsOffered": ["search_knowledge_base", "get_customer_details", "get_order_status", "create_support_ticket", "escalate_to_human"],
        "historyMessages": 0,
        "usedSummary": false,
        "injectionSuspected": false,
        "trace": [
          { "type": "llm", "durationMs": 912, "promptTokens": 1460, "completionTokens": 22, "toolCalls": ["search_knowledge_base"] },
          { "type": "tool", "name": "search_knowledge_base", "status": "succeeded", "durationMs": 184, "error": null },
          { "type": "llm", "durationMs": 1702, "promptTokens": 1660, "completionTokens": 74, "toolCalls": [] }
        ]
      },
      "createdAt": "2026-12-04T11:21:03.000Z"
    },
    "replayed": false
  }
}
```

`citations` only ever contain chunks that were actually retrieved in this turn; `[n]` markers the model
invented are removed from the text.

Errors:

| Status | Code | When |
|---|---|---|
| 404 | `CONVERSATION_NOT_FOUND` | Unknown conversation (or another org's) |
| 409 | `CONVERSATION_BUSY` | The previous message is still being answered |
| 409 | `CONVERSATION_CLOSED` | Conversation was closed |
| 429 | `RATE_LIMITED` | Too many messages this minute |
| 502 | `ASSISTANT_UNAVAILABLE` | LLM provider failed. The user message is saved; resend with the same `clientMessageId` to get the answer without duplicating it |

### `GET /v1/conversations/:conversationId/messages`

Full history, oldest first (same message shape as above).

### `GET /v1/conversations/:conversationId/tool-executions`

Execution trace: every tool the agent ran, with arguments, result, status and duration.

```json
{
  "data": [
    {
      "id": "e3f4...",
      "messageId": "83bc...",
      "toolName": "get_order_status",
      "arguments": { "orderNumber": "ORD-1001" },
      "result": { "orderNumber": "ORD-1001", "status": "shipped", "carrier": "UPS", "trackingNumber": "1Z999AA10123456784", "estimatedDelivery": "2026-12-08", "...": "..." },
      "status": "succeeded",
      "error": null,
      "durationMs": 6,
      "createdAt": "2026-12-04T11:25:01.000Z"
    }
  ]
}
```

### `POST /v1/conversations/:conversationId/close`

Marks the conversation `closed`; new messages get `409 CONVERSATION_CLOSED`.

---

## Streaming (SSE)

Add `?stream=true` to `POST /v1/conversations/:conversationId/messages` to receive
[Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) while the agent works:

```bash
curl -N -X POST "http://localhost:3000/v1/conversations/$CONV_ID/messages?stream=true" \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "content": "Where is my order ORD-1001?" }'
```

```text
event: tool_call
data: {"type":"tool_call","name":"get_order_status","arguments":"{\"orderNumber\":\"ORD-1001\"}"}

event: tool_result
data: {"type":"tool_result","name":"get_order_status","status":"succeeded"}

event: delta
data: {"text":"Your Acme PowerBlend 900"}

event: delta
data: {"text":" blender shipped with UPS"}

event: done
data: {"userMessage":{...},"assistantMessage":{...},"replayed":false}
```

| Event | Data |
|---|---|
| `tool_call` | Tool the agent decided to call, with its arguments |
| `tool_result` | `succeeded` or `failed` |
| `delta` | Next piece of the answer text |
| `done` | Same body as the non-streaming response (final text with citations resolved) |
| `error` | `{ "code", "message" }` if the turn fails after streaming started |

Errors that happen before streaming starts (404, 409, 429, validation) are normal JSON responses.
A demo client is included: `npm run chat -- jane.cooper@example.com`.

---

## Prompt versions

Each organization can configure its agent's name and instructions (persona, tone, business rules).
Every save creates a new version; exactly one is active. Fixed base rules (grounding, citations,
security) are always added by the server and cannot be switched off by configuration.
Each assistant message records the `promptVersion` that produced it.

### `POST /v1/prompts`

```bash
curl -X POST http://localhost:3000/v1/prompts \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "agentName": "Ava", "instructions": "You are Ava, Acme Home'\''s friendly assistant. Be warm and concise.", "activate": true }'
```

`201`

```json
{ "data": { "id": "d578...", "orgId": "848b972c-...", "version": 2, "agentName": "Ava", "instructions": "You are Ava, ...", "isActive": true, "createdAt": "2026-12-04T12:00:00.000Z" } }
```

`activate` defaults to `true`.

### `GET /v1/prompts`

All versions, newest first. `GET /v1/prompts/active`: the active one (`404 NO_ACTIVE_PROMPT` = defaults are used).

### `POST /v1/prompts/:version/activate`

Roll back or forward to a saved version. `404 PROMPT_VERSION_NOT_FOUND`.

---

## Customers and orders (mock data)

Loaded by `npm run seed` from `samples/mock-data.json`; used by the agent's tools.

### `GET /v1/customers`

```json
{ "data": [ { "id": "8779...", "name": "Jane Cooper", "email": "jane.cooper@example.com", "phone": "+1 415 555 0101", "plan": "premium", "createdAt": "..." } ] }
```

### `GET /v1/customers/:customerId/orders`

```json
{
  "data": [
    {
      "orderNumber": "ORD-1001",
      "status": "shipped",
      "items": [{ "name": "Acme PowerBlend 900 Blender", "quantity": 1, "priceCents": 12999 }],
      "totalCents": 12999,
      "currency": "USD",
      "carrier": "UPS",
      "trackingNumber": "1Z999AA10123456784",
      "estimatedDelivery": "2026-12-08",
      "placedAt": "2026-12-01T15:20:00.000Z"
    }
  ]
}
```

---

## Tickets and escalations

What the agent's `create_support_ticket` and `escalate_to_human` tools created.

### `GET /v1/tickets?conversationId=&status=open`

```json
{
  "data": [
    {
      "id": "f1e2...",
      "conversationId": "5e17ca99-...",
      "customerId": "8779...",
      "contactEmail": "jane.cooper@example.com",
      "ticketNumber": "TCK-7KQ2MX",
      "subject": "Blender arrived with a cracked jar (ORD-1001)",
      "description": "Customer reports the PowerBlend 900 jar was cracked on arrival. Wants a replacement.",
      "category": "order",
      "priority": "medium",
      "status": "open",
      "createdAt": "2026-12-04T11:30:00.000Z"
    }
  ]
}
```

At most one **open** ticket per category per conversation: asking again returns the existing ticket.
`contactEmail` is the signed-in customer's email, or the email an anonymous visitor gave (the tool requires one).

### `GET /v1/escalations?status=pending`

```json
{ "data": [ { "id": "aa11...", "conversationId": "5e17ca99-...", "reason": "Customer asked for a human about a disputed charge", "priority": "high", "status": "pending", "createdAt": "..." } ] }
```

At most one unresolved escalation per conversation.

---

## Usage and cost

### `GET /v1/usage?days=30`

LLM token usage and estimated cost of the organization's assistant replies.

```json
{
  "data": {
    "days": 30,
    "totals": { "replies": 12, "promptTokens": 38211, "completionTokens": 1480, "costUsd": 0.017652 },
    "byModel": [ { "model": "gpt-4.1-mini-2025-04-14", "replies": 12, "promptTokens": 38211, "completionTokens": 1480, "costUsd": 0.017652 } ]
  }
}
```

Prices come from `CHAT_PRICE_INPUT_PER_1M` / `CHAT_PRICE_OUTPUT_PER_1M`.

---

## Error codes

| Status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_ORG_ID`, `FILE_REQUIRED`, `EMPTY_FILE`, `INVALID_UPLOAD` |
| 401 | `MISSING_API_KEY`, `INVALID_API_KEY`, `INVALID_ADMIN_KEY` |
| 404 | `NOT_FOUND` (route), `ORGANIZATION_NOT_FOUND`, `KNOWLEDGE_BASE_NOT_FOUND`, `DOCUMENT_NOT_FOUND`, `CONVERSATION_NOT_FOUND`, `CUSTOMER_NOT_FOUND`, `PROMPT_VERSION_NOT_FOUND`, `NO_ACTIVE_PROMPT` |
| 409 | `SLUG_TAKEN`, `KNOWLEDGE_BASE_EXISTS`, `DUPLICATE_DOCUMENT`, `DOCUMENT_BUSY`, `CONVERSATION_BUSY`, `CONVERSATION_CLOSED` |
| 413 | `FILE_TOO_LARGE` |
| 415 | `UNSUPPORTED_FILE_TYPE` |
| 429 | `RATE_LIMITED` |
| 500 | `INTERNAL_ERROR` (details are logged, never returned) |
| 502 | `ASSISTANT_UNAVAILABLE` |
| 503 | `QUEUE_UNAVAILABLE` |
