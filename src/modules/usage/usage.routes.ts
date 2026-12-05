import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { getOrg } from '../../middleware/auth.js';

export const usageRouter = Router();

const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

interface UsageRow {
  model: string | null;
  replies: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

// LLM token and cost tracking: totals of the org's assistant replies over the last N days.
usageRouter.get('/usage', async (req, res) => {
  const { days } = usageQuery.parse(req.query);

  // For each model: how many replies, total tokens in/out and total cost, in the last `days` days.
  const { rows } = await pool.query<UsageRow>(
    `SELECT model,
            count(*)::int AS replies,
            coalesce(sum(prompt_tokens), 0)::int AS "promptTokens",
            coalesce(sum(completion_tokens), 0)::int AS "completionTokens",
            coalesce(sum(cost_usd), 0) AS "costUsd"
     FROM messages
     WHERE org_id = $1 AND role = 'assistant' AND created_at >= now() - make_interval(days => $2)
     GROUP BY model
     ORDER BY "costUsd" DESC`,
    [getOrg(req).id, days],
  );

  const totals = rows.reduce(
    (sum, row) => ({
      replies: sum.replies + row.replies,
      promptTokens: sum.promptTokens + row.promptTokens,
      completionTokens: sum.completionTokens + row.completionTokens,
      costUsd: Math.round((sum.costUsd + row.costUsd) * 1e6) / 1e6,
    }),
    { replies: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 },
  );

  res.json({ data: { days, totals, byModel: rows } });
});
