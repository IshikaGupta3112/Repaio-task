import type { Organization } from '../modules/organizations/organizations.repo.js';

// Adds `req.org` (set by the requireApiKey middleware) to Express's Request type.
declare global {
  namespace Express {
    interface Request {
      org?: Organization;
    }
  }
}

export {};
