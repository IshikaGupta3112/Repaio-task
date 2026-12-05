import { fileURLToPath } from 'node:url';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { defaultDeps, type AppDeps } from './deps.js';
import { logger } from './lib/logger.js';
import { requireAdmin, requireApiKey } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { rateLimit } from './middleware/rate-limit.js';
import { createConversationsRouter } from './modules/conversations/conversations.routes.js';
import { customersRouter } from './modules/customers/customers.routes.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { knowledgeBasesRouter } from './modules/knowledge-bases/knowledge-bases.routes.js';
import { adminRouter } from './modules/organizations/admin.routes.js';
import { organizationRouter } from './modules/organizations/organization.routes.js';
import { promptsRouter } from './modules/prompts/prompts.routes.js';
import { createSearchRouter } from './modules/search/search.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { usageRouter } from './modules/usage/usage.routes.js';

// Builds the Express app without starting it, so tests can use it directly (with fake deps).
export function createApp(overrides: Partial<AppDeps> = {}) {
  const deps: AppDeps = { ...defaultDeps(), ...overrides };
  const app = express();

  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '1mb' }));

  // Public: health check, and a small demo chat page (public/index.html) at "/"
  app.use(healthRouter);
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  // Platform admin: create organizations and API keys (x-admin-key header)
  app.use('/admin', requireAdmin, adminRouter);

  // Tenant API: everything below knows the calling organization (x-api-key header)
  app.use(
    '/v1',
    requireApiKey,
    rateLimit({ name: 'api', limit: env.RATE_LIMIT_PER_MINUTE }),
    organizationRouter,
    knowledgeBasesRouter,
    documentsRouter,
    createSearchRouter(deps),
    createConversationsRouter(deps, rateLimit({ name: 'chat', limit: env.CHAT_RATE_LIMIT_PER_MINUTE })),
    customersRouter,
    promptsRouter,
    supportRouter,
    usageRouter,
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
