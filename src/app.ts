import express from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from './lib/logger.js';
import { requireAdmin, requireApiKey } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { knowledgeBasesRouter } from './modules/knowledge-bases/knowledge-bases.routes.js';
import { adminRouter } from './modules/organizations/admin.routes.js';

// Builds the Express app without starting it, so tests can use it directly.
export function createApp() {
  const app = express();

  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '1mb' }));

  // Public
  app.use(healthRouter);

  // Platform admin: create organizations and API keys (x-admin-key header)
  app.use('/admin', requireAdmin, adminRouter);

  // Tenant API: everything below knows the calling organization (x-api-key header)
  app.use('/v1', requireApiKey, knowledgeBasesRouter, documentsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
