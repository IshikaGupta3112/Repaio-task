-- Up Migration

-- A named collection of documents inside an organization, e.g. "Refund policies".
CREATE TABLE knowledge_bases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name),                          -- no two KBs with the same name in one org
  UNIQUE (id, org_id)                             -- lets child tables reference (id, org_id) together
);

CREATE TRIGGER knowledge_bases_updated_at BEFORE UPDATE ON knowledge_bases
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One uploaded file (PDF or TXT) and its processing status.
CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL,
  knowledge_base_id  uuid NOT NULL,
  filename           text NOT NULL,
  mime_type          text NOT NULL CHECK (mime_type IN ('application/pdf', 'text/plain')),
  size_bytes         integer NOT NULL,
  content_hash       text NOT NULL,                -- SHA-256 of the file, used to detect duplicate uploads
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  error              text,                         -- why processing failed, if it did
  version            integer NOT NULL DEFAULT 1,   -- bumped on every re-index; part of the job id
  chunk_count        integer NOT NULL DEFAULT 0,
  processed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  -- Tenant safety: the database itself rejects a document whose org doesn't match its KB's org.
  FOREIGN KEY (knowledge_base_id, org_id) REFERENCES knowledge_bases(id, org_id) ON DELETE CASCADE,
  UNIQUE (knowledge_base_id, content_hash),        -- same file can't be uploaded twice into one KB
  UNIQUE (id, org_id, knowledge_base_id)           -- lets chunks reference all three together
);

CREATE INDEX documents_org_kb_idx ON documents(org_id, knowledge_base_id);

CREATE TRIGGER documents_updated_at BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The original uploaded file bytes. Kept in Postgres (not on disk) so the API and the worker
-- can run on different machines and still both read it. Separate table so listing documents
-- never loads file contents.
CREATE TABLE document_files (
  document_id  uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  data         bytea NOT NULL
);

-- A small piece of a document's text plus its embedding. This is what RAG searches over.
CREATE TABLE document_chunks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL,
  knowledge_base_id  uuid NOT NULL,
  document_id        uuid NOT NULL,
  chunk_index        integer NOT NULL,             -- position of the chunk in the document (0, 1, 2...)
  content            text NOT NULL,
  token_count        integer NOT NULL,
  page_number        integer,                      -- PDF page the chunk came from (null for TXT)
  embedding          vector(1536) NOT NULL,        -- 1536 numbers = OpenAI text-embedding-3-small size

  -- Keyword-search version of the content, kept up to date by Postgres automatically.
  content_tsv        tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),

  -- Tenant safety again: chunk's org and KB must match its document's org and KB.
  FOREIGN KEY (document_id, org_id, knowledge_base_id)
    REFERENCES documents(id, org_id, knowledge_base_id) ON DELETE CASCADE,
  UNIQUE (document_id, chunk_index)                -- a retry can never create a second chunk #3
);

-- Fast "find the most similar vectors" index (HNSW, cosine distance).
CREATE INDEX document_chunks_embedding_idx ON document_chunks
  USING hnsw (embedding vector_cosine_ops);

-- Fast keyword search index.
CREATE INDEX document_chunks_content_tsv_idx ON document_chunks USING gin (content_tsv);

-- Every search filters by org (and often KB) first.
CREATE INDEX document_chunks_org_kb_idx ON document_chunks(org_id, knowledge_base_id);

-- Down Migration

DROP TABLE IF EXISTS document_chunks;
DROP TABLE IF EXISTS document_files;
DROP TABLE IF EXISTS documents;
DROP TABLE IF EXISTS knowledge_bases;
