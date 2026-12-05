import { z } from 'zod';

// Load .env into process.env if the file exists (Node's built-in loader, no dotenv needed).
try {
  process.loadEnvFile();
} catch {
  // No .env file: rely on real environment variables (e.g. in production).
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),

  // Protects the /admin routes that create organizations and API keys.
  ADMIN_API_KEY: z.string().min(24, 'ADMIN_API_KEY must be at least 24 characters'),

  OPENAI_API_KEY: z.string().min(1),
  EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  CHAT_MODEL: z.string().default('gpt-4.1-mini'),
  // USD per 1M tokens for CHAT_MODEL, used for cost tracking. Defaults are gpt-4.1-mini's prices.
  CHAT_PRICE_INPUT_PER_1M: z.coerce.number().nonnegative().default(0.4),
  CHAT_PRICE_OUTPUT_PER_1M: z.coerce.number().nonnegative().default(1.6),

  // Chunks whose vector similarity is below this are treated as "not relevant" (0..1).
  RAG_MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(0.3),
  // Relevance check after search: an LLM grades each found chunk and drops the ones that don't answer.
  RAG_RERANK: z.stringbool().default(true),
  RERANK_MODEL: z.string().optional(), // defaults to CHAT_MODEL

  // Requests per minute per organization.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  CHAT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),

  MAX_UPLOAD_MB: z.coerce.number().positive().default(20),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
});

const parsed = envSchema.safeParse(process.env);

// Fail fast at startup instead of crashing later with a confusing error.
if (!parsed.success) {
  console.error('Invalid environment variables:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;

// Must match the vector(1536) column in the knowledge-base migration.
export const EMBEDDING_DIMENSIONS = 1536;
