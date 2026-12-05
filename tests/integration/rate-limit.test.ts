import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { redis } from '../../src/lib/redis.js';
import { errorHandler } from '../../src/middleware/error-handler.js';
import { rateLimit } from '../../src/middleware/rate-limit.js';
import type { Organization } from '../../src/modules/organizations/organizations.repo.js';

afterAll(async () => {
  await pool.end();
  await redis.quit();
});

// A tiny app with only the rate limiter, pretending each request is from the given org.
function limitedApp(limit: number) {
  const app = express();
  app.use((req, _res, next) => {
    req.org = { id: String(req.header('x-org')) } as Organization;
    req.log = { warn: () => {} } as never;
    next();
  });
  app.get('/ping', rateLimit({ name: `test-${Date.now()}`, limit }), (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
}

describe('rate limiting', () => {
  it('allows `limit` requests per window per organization, then returns 429', async () => {
    const app = limitedApp(2);

    expect((await request(app).get('/ping').set('x-org', 'org-a')).status).toBe(200);
    const second = await request(app).get('/ping').set('x-org', 'org-a');
    expect(second.headers['ratelimit-remaining']).toBe('0');

    const third = await request(app).get('/ping').set('x-org', 'org-a');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect(third.headers['retry-after']).toBeDefined();

    // Another organization has its own budget.
    expect((await request(app).get('/ping').set('x-org', 'org-b')).status).toBe(200);
  });
});
