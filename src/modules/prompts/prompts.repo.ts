import { pool, withTransaction } from '../../db/pool.js';

export interface PromptVersion {
  id: string;
  orgId: string;
  version: number;
  agentName: string;
  instructions: string;
  isActive: boolean;
  createdAt: Date;
}

const PROMPT_COLUMNS = `
  id, org_id AS "orgId", version, agent_name AS "agentName", instructions,
  is_active AS "isActive", created_at AS "createdAt"`;

// Saves new instructions as the next version number. Old versions are kept, so you can see
// what changed and roll back by activating an older version.
export async function createPromptVersion(
  orgId: string,
  input: { agentName: string; instructions: string; activate: boolean },
): Promise<PromptVersion> {
  return withTransaction(async (client) => {
    // Lock this org's row so two simultaneous saves can't both pick the same next version number.
    await client.query(`SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE`, [orgId]);

    if (input.activate) {
      // Only one version may be active: switch the current one off first.
      await client.query(`UPDATE prompt_versions SET is_active = false WHERE org_id = $1 AND is_active`, [orgId]);
    }

    // Insert with version = (highest existing version for this org) + 1, or 1 if none yet.
    const { rows } = await client.query<PromptVersion>(
      `INSERT INTO prompt_versions (org_id, version, agent_name, instructions, is_active)
       VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM prompt_versions WHERE org_id = $1), $2, $3, $4)
       RETURNING ${PROMPT_COLUMNS}`,
      [orgId, input.agentName, input.instructions, input.activate],
    );
    return rows[0]!;
  });
}

export async function listPromptVersions(orgId: string): Promise<PromptVersion[]> {
  const { rows } = await pool.query<PromptVersion>(
    `SELECT ${PROMPT_COLUMNS} FROM prompt_versions WHERE org_id = $1 ORDER BY version DESC`,
    [orgId],
  );
  return rows;
}

export async function getActivePrompt(orgId: string): Promise<PromptVersion | null> {
  const { rows } = await pool.query<PromptVersion>(
    `SELECT ${PROMPT_COLUMNS} FROM prompt_versions WHERE org_id = $1 AND is_active`,
    [orgId],
  );
  return rows[0] ?? null;
}

// Makes the given version the active one. Returns null if that version doesn't exist.
export async function activatePromptVersion(orgId: string, version: number): Promise<PromptVersion | null> {
  return withTransaction(async (client) => {
    const { rows: existing } = await client.query(
      `SELECT 1 FROM prompt_versions WHERE org_id = $1 AND version = $2`,
      [orgId, version],
    );
    if (existing.length === 0) return null;

    await client.query(`UPDATE prompt_versions SET is_active = false WHERE org_id = $1 AND is_active`, [orgId]);
    const { rows } = await client.query<PromptVersion>(
      `UPDATE prompt_versions SET is_active = true WHERE org_id = $1 AND version = $2 RETURNING ${PROMPT_COLUMNS}`,
      [orgId, version],
    );
    return rows[0]!;
  });
}
