import { pino } from 'pino';
import { env } from '../config/env.js';

export const logger = pino({
  level: env.LOG_LEVEL,
  // Pretty, colored logs in development; plain JSON everywhere else.
  transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
});
