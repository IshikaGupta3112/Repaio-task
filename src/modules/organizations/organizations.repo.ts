import type pg from 'pg';
import { pool, withTransaction } from '../../db/pool.js';
import { apiKeyPrefix, generateApiKey, hashApiKey } from '../../lib/api-keys.js';
import { AppError } from '../../lib/errors.js';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
}

// An API key record plus the plain key. The plain key exists only in this response.
export interface NewApiKey extends ApiKeyInfo {
  key: string;
}

type Queryable = pg.Pool | pg.PoolClient;

const ORG_COLUMNS = `id, name, slug, created_at AS "createdAt"`;

// Creates an organization and its first API key together (both or neither).
export async function createOrganizationWithKey(input: { name: string; slug: string }) {
  return withTransaction(async (client) => {
    // ON CONFLICT DO NOTHING: if the slug is taken, insert nothing and return no row.
    const { rows } = await client.query<Organization>(
      `INSERT INTO organizations (name, slug) VALUES ($1, $2)
       ON CONFLICT (slug) DO NOTHING
       RETURNING ${ORG_COLUMNS}`,
      [input.name, input.slug],
    );
    const organization = rows[0];
    if (!organization) {
      throw new AppError(409, 'SLUG_TAKEN', `An organization with slug "${input.slug}" already exists`);
    }

    const apiKey = await createApiKey(organization.id, 'default', client);
    return { organization, apiKey };
  });
}

// Generates a key, stores only its hash, and returns the plain key once.
export async function createApiKey(orgId: string, name: string, db: Queryable = pool): Promise<NewApiKey> {
  const key = generateApiKey();
  const { rows } = await db.query<ApiKeyInfo>(
    `INSERT INTO api_keys (org_id, name, key_prefix, key_hash) VALUES ($1, $2, $3, $4)
     RETURNING id, name, key_prefix AS "prefix", created_at AS "createdAt"`,
    [orgId, name, apiKeyPrefix(key), hashApiKey(key)],
  );
  return { ...rows[0]!, key };
}

// Key rotation: switches off every active key of the organization and issues one new key, in one
// transaction (so the org is never left with zero working keys if something fails halfway).
export async function rotateApiKeys(orgId: string): Promise<{ apiKey: NewApiKey; revokedKeys: number }> {
  return withTransaction(async (client) => {
    // Revoke = set revoked_at; the auth lookup ignores revoked keys. Rows are kept for history.
    const { rowCount } = await client.query(
      `UPDATE api_keys SET revoked_at = now() WHERE org_id = $1 AND revoked_at IS NULL`,
      [orgId],
    );
    const apiKey = await createApiKey(orgId, `rotated ${new Date().toISOString().slice(0, 10)}`, client);
    return { apiKey, revokedKeys: rowCount ?? 0 };
  });
}

// For the admin list: each organization plus the visible start of its newest active key
// (the full key can't be shown: only its hash is stored).
export async function listOrganizations(): Promise<(Organization & { keyPrefix: string | null })[]> {
  const { rows } = await pool.query<Organization & { keyPrefix: string | null }>(
    `SELECT o.id, o.name, o.slug, o.created_at AS "createdAt",
            (SELECT k.key_prefix FROM api_keys k
             WHERE k.org_id = o.id AND k.revoked_at IS NULL
             ORDER BY k.created_at DESC LIMIT 1) AS "keyPrefix"
     FROM organizations o
     ORDER BY o.created_at`,
  );
  return rows;
}

export async function findOrganizationById(orgId: string): Promise<Organization | null> {
  const { rows } = await pool.query<Organization>(
    `SELECT ${ORG_COLUMNS} FROM organizations WHERE id = $1`,
    [orgId],
  );
  return rows[0] ?? null;
}

// Finds the organization that owns an (unrevoked) API key.
export async function findOrganizationByApiKeyHash(
  keyHash: string,
): Promise<{ organization: Organization; apiKeyId: string } | null> {
  const { rows } = await pool.query<Organization & { apiKeyId: string }>(
    `SELECT o.id, o.name, o.slug, o.created_at AS "createdAt", k.id AS "apiKeyId"
     FROM api_keys k
     JOIN organizations o ON o.id = k.org_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [keyHash],
  );
  const row = rows[0];
  if (!row) return null;
  const { apiKeyId, ...organization } = row;
  return { organization, apiKeyId };
}

// Records key usage, at most once a minute per key so we don't write on every request.
export async function touchApiKey(apiKeyId: string): Promise<void> {
  await pool.query(
    `UPDATE api_keys SET last_used_at = now()
     WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [apiKeyId],
  );
}
