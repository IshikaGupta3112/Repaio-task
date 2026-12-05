// Tiny terminal chat client for demos: talks to the running API with streaming (SSE).
// Usage: npm run chat                          (Acme Home, anonymous visitor)
//        npm run chat -- jane.cooper@example.com (chat as a signed-in customer)
// Reads the API key from seed-output.json (created by npm run seed), or from the API_KEY env var.
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const BASE_URL = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const customerEmail = process.argv[2];

function apiKey(): string {
  if (process.env.API_KEY) return process.env.API_KEY;
  if (existsSync('seed-output.json')) {
    const seeded = JSON.parse(readFileSync('seed-output.json', 'utf8')) as { apiKey: string }[];
    if (seeded[0]) return seeded[0].apiKey;
  }
  throw new Error('No API key: run npm run seed first, or set API_KEY');
}

const headers = { 'content-type': 'application/json', 'x-api-key': apiKey() };

async function startConversation(): Promise<string> {
  const res = await fetch(`${BASE_URL}/v1/conversations`, {
    method: 'POST',
    headers,
    body: JSON.stringify(customerEmail ? { customerEmail } : {}),
  });
  const body = (await res.json()) as { data?: { id: string }; error?: { message: string } };
  if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  return body.data!.id;
}

// Sends one message and prints the streamed events as they arrive.
async function sendMessage(conversationId: string, content: string) {
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages?stream=true`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content }),
  });
  if (!res.ok || !res.body) {
    console.log(`\n[error] HTTP ${res.status}: ${await res.text()}`);
    return;
  }

  process.stdout.write('\nassistant> ');
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    // SSE events are separated by a blank line.
    let end: number;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = raw.match(/^event: (.+)$/m)?.[1];
      const data = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] ?? '{}');

      if (event === 'delta') process.stdout.write(data.text);
      if (event === 'tool_call') process.stdout.write(`\n  [tool] ${data.name} ${data.arguments}\n`);
      if (event === 'tool_result') process.stdout.write(`  [tool] ${data.name} -> ${data.status}\n`);
      if (event === 'error') process.stdout.write(`\n[error] ${data.code}: ${data.message}`);
      if (event === 'done') {
        const answer = data.assistantMessage;
        console.log(`\n\n  final: ${answer.content}`);
        for (const citation of answer.citations) {
          const page = citation.pageNumber ? `, page ${citation.pageNumber}` : '';
          console.log(`  [${citation.sourceId}] ${citation.filename}${page}`);
        }
        console.log(`  (${answer.promptTokens} + ${answer.completionTokens} tokens, $${answer.costUsd})`);
      }
    }
  }
}

const conversationId = await startConversation();
console.log(`Conversation ${conversationId} ${customerEmail ? `as ${customerEmail}` : '(anonymous visitor)'}`);
console.log('Type a message, or "exit" to quit.');

const rl = createInterface({ input: process.stdin, output: process.stdout });
while (true) {
  const line = (await rl.question('\nyou> ')).trim();
  if (line === 'exit' || line === 'quit') break;
  if (line) await sendMessage(conversationId, line);
}
rl.close();
