import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors.js';
import { redis } from '../lib/redis.js';

// Fixed-window rate limit per organization, counted in Redis so it works across several API
// processes. Each minute gets its own counter key, e.g. "ratelimit:chat:<orgId>:28512345".
export function rateLimit(options: { name: string; limit: number; windowSeconds?: number }): RequestHandler {
  const windowSeconds = options.windowSeconds ?? 60;

  return async (req, res, next) => {
    const orgId = req.org?.id;
    if (!orgId) return next();

    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const key = `ratelimit:${options.name}:${orgId}:${window}`;

    let count: number;
    try {
      // INCR adds 1 and returns the new count; EXPIRE removes the key after the window.
      const results = await redis.multi().incr(key).expire(key, windowSeconds).exec();
      count = Number(results?.[0]?.[1] ?? 0);
    } catch (err) {
      // If Redis is down, let the request through rather than blocking every customer.
      req.log.warn({ err }, 'Rate limiter unavailable');
      return next();
    }

    const resetSeconds = (window + 1) * windowSeconds - Math.floor(Date.now() / 1000);
    res.set({
      'RateLimit-Limit': String(options.limit),
      'RateLimit-Remaining': String(Math.max(0, options.limit - count)),
      'RateLimit-Reset': String(resetSeconds),
    });

    if (count > options.limit) {
      res.set('Retry-After', String(resetSeconds));
      throw new AppError(429, 'RATE_LIMITED', `Too many requests; try again in ${resetSeconds}s`);
    }
    next();
  };
}
