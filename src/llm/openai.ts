import OpenAI from 'openai';
import { env } from '../config/env.js';

// Single OpenAI client for the app. The SDK itself retries rate limits and 5xx errors twice.
export const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY, maxRetries: 2, timeout: 60_000 });
