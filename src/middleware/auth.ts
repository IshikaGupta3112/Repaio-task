import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { hashApiKey, secretsEqual } from '../lib/api-keys.js';
import { AppError } from '../lib/errors.js';
import {
  findOrganizationById,
  findOrganizationByApiKeyHash,
  touchApiKey,
  type Organization,
} from '../modules/organizations/organizations.repo.js';

// Identifies the calling organization and attaches it to req.org. Two ways in:
// 1. Normal: the organization's own key in `x-api-key`.
// 2. Platform admin acting as an organization (support/impersonation): `x-admin-key` + `x-org-id`.
//    An org id is only accepted together with the admin key, so organizations can't reach each other.
// Every tenant-scoped query then uses req.org.id, never an org id from the request body.
export const requireApiKey: RequestHandler = async (req, _res, next) => {
  const adminKey = req.header('x-admin-key');
  const actingAsOrgId = req.header('x-org-id');

  if (adminKey && actingAsOrgId) {
    if (!secretsEqual(adminKey, env.ADMIN_API_KEY)) {
      throw new AppError(401, 'INVALID_ADMIN_KEY', 'Missing or invalid x-admin-key header');
    }
    if (!z.uuid().safeParse(actingAsOrgId).success) {
      throw new AppError(400, 'INVALID_ORG_ID', 'x-org-id must be an organization id (UUID)');
    }
    const organization = await findOrganizationById(actingAsOrgId);
    if (!organization) throw new AppError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');

    req.org = organization;
    req.log = req.log.child({ orgId: organization.id, actingAsAdmin: true });
    // Audit trail: every admin action inside an organization is logged.
    req.log.info({ method: req.method, path: req.originalUrl }, 'Platform admin acting as organization');
    return next();
  }

  const key = req.header('x-api-key');
  if (!key) throw new AppError(401, 'MISSING_API_KEY', 'Send your API key in the x-api-key header');

  const match = await findOrganizationByApiKeyHash(hashApiKey(key));
  if (!match) throw new AppError(401, 'INVALID_API_KEY', 'API key is invalid or revoked');

  req.org = match.organization;
  req.log = req.log.child({ orgId: match.organization.id });

  // Bookkeeping only: don't make the request wait for it.
  touchApiKey(match.apiKeyId).catch((err) => req.log.warn({ err }, 'Failed to update API key usage'));
  next();
};

// Protects /admin routes with the ADMIN_API_KEY secret from the environment.
export const requireAdmin: RequestHandler = (req, _res, next) => {
  const key = req.header('x-admin-key');
  if (!key || !secretsEqual(key, env.ADMIN_API_KEY)) {
    throw new AppError(401, 'INVALID_ADMIN_KEY', 'Missing or invalid x-admin-key header');
  }
  next();
};

// The authenticated organization for this request (only valid after requireApiKey).
export function getOrg(req: Request): Organization {
  if (!req.org) throw new AppError(401, 'UNAUTHENTICATED', 'Request is not authenticated');
  return req.org;
}
