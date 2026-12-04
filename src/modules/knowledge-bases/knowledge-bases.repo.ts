import { pool } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';

export interface KnowledgeBase {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  documentCount: number;
  createdAt: Date;
  updatedAt: Date;
}

// Every query below filters by org_id, so an org can only ever see its own knowledge bases.
const KB_COLUMNS = `
  kb.id, kb.org_id AS "orgId", kb.name, kb.description,
  (SELECT count(*)::int FROM documents d WHERE d.knowledge_base_id = kb.id) AS "documentCount",
  kb.created_at AS "createdAt", kb.updated_at AS "updatedAt"`;

export async function createKnowledgeBase(
  orgId: string,
  input: { name: string; description?: string | undefined },
): Promise<KnowledgeBase> {
  // ON CONFLICT DO NOTHING: a duplicate name inserts nothing and returns no row.
  const { rows } = await pool.query<KnowledgeBase>(
    `INSERT INTO knowledge_bases AS kb (org_id, name, description) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, name) DO NOTHING
     RETURNING ${KB_COLUMNS}`,
    [orgId, input.name, input.description ?? null],
  );
  if (!rows[0]) {
    throw new AppError(409, 'KNOWLEDGE_BASE_EXISTS', `A knowledge base named "${input.name}" already exists`);
  }
  return rows[0];
}

export async function listKnowledgeBases(orgId: string): Promise<KnowledgeBase[]> {
  const { rows } = await pool.query<KnowledgeBase>(
    `SELECT ${KB_COLUMNS} FROM knowledge_bases kb WHERE kb.org_id = $1 ORDER BY kb.created_at`,
    [orgId],
  );
  return rows;
}

export async function getKnowledgeBase(orgId: string, knowledgeBaseId: string): Promise<KnowledgeBase | null> {
  const { rows } = await pool.query<KnowledgeBase>(
    `SELECT ${KB_COLUMNS} FROM knowledge_bases kb WHERE kb.id = $1 AND kb.org_id = $2`,
    [knowledgeBaseId, orgId],
  );
  return rows[0] ?? null;
}

// Deleting a knowledge base also deletes its documents, files and chunks (ON DELETE CASCADE).
export async function deleteKnowledgeBase(orgId: string, knowledgeBaseId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM knowledge_bases WHERE id = $1 AND org_id = $2`,
    [knowledgeBaseId, orgId],
  );
  return rowCount === 1;
}
