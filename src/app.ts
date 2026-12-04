import express from 'express';
import { pinoHttp } from 'pino-http';
import { defaultDeps, type AppDeps } from './deps.js';
import { logger } from './lib/logger.js';
import { requireAdmin, requireApiKey } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { knowledgeBasesRouter } from './modules/knowledge-bases/knowledge-bases.routes.js';
import { customersRouter } from './modules/customers/customers.routes.js';
import { adminRouter } from './modules/organizations/admin.routes.js';
import { promptsRouter } from './modules/prompts/prompts.routes.js';
import { createSearchRouter } from './modules/search/search.routes.js';
import { supportRouter } from './modules/support/support.routes.js';

// Builds the Express app without starting it, so tests can use it directly (with fake deps).
export function createApp(overrides: Partial<AppDeps> = {}) {
  const deps: AppDeps = { ...defaultDeps(), ...overrides };
  const app = express();

  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '1mb' }));

  // Public
  app.use(healthRouter);

  // Platform admin: create organizations and API keys (x-admin-key header)
  app.use('/admin', requireAdmin, adminRouter);

  // Tenant API: everything below knows the calling organization (x-api-key header)
  app.use(
    '/v1',
    requireApiKey,
    knowledgeBasesRouter,
    documentsRouter,
    createSearchRouter(deps),
    customersRouter,
    promptsRouter,
    supportRouter,
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
