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
