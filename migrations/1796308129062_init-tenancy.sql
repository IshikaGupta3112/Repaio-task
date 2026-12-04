-- Up Migration

-- pgvector adds the `vector` column type and similarity search.
CREATE EXTENSION IF NOT EXISTS vector;

-- Reusable trigger function: sets updated_at to "now" whenever a row is updated.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- A tenant: one company using the support platform. Everything else belongs to an organization.
CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,              -- short readable id, e.g. "acme"
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER organizations_updated_at BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- API keys identify which organization is calling the API.
-- We store only a SHA-256 hash of the key, never the key itself (like a password).
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name          text NOT NULL,                   -- label, e.g. "production"
  key_prefix    text NOT NULL,                   -- first few characters, safe to show in a UI
  key_hash      text NOT NULL UNIQUE,            -- what we look up on every request
  last_used_at  timestamptz,
  revoked_at    timestamptz,                     -- set to disable a key without deleting it
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX api_keys_org_id_idx ON api_keys(org_id);

-- Down Migration

DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS organizations;
DROP FUNCTION IF EXISTS set_updated_at();
