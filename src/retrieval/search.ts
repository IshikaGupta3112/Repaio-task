import { env } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import type { Embedder } from '../llm/embeddings.js';
import { reciprocalRankFusion, toKeywordQuery } from './rank-fusion.js';

export interface SearchResult {
  chunkId: string;
  documentId: string;
  knowledgeBaseId: string;
  filename: string;
  pageNumber: number | null;
  chunkIndex: number;
  content: string;
  similarity: number | null; // cosine similarity 0..1 (null if it only matched by keyword)
  score: number; // fused RRF score used for the final order
}

export interface SearchOptions {
  knowledgeBaseId?: string | null | undefined; // limit to one knowledge base
  limit?: number; // results returned
  candidates?: number; // results taken from each search before fusing
  minSimilarity?: number;
  mode?: 'hybrid' | 'vector' | 'keyword'; // single modes exist for the retrieval evaluation
}

type Candidate = Omit<SearchResult, 'score' | 'similarity'> & { similarity?: number };

const CHUNK_COLUMNS = `
  c.id AS "chunkId", c.document_id AS "documentId", c.knowledge_base_id AS "knowledgeBaseId",
  d.filename, c.page_number AS "pageNumber", c.chunk_index AS "chunkIndex", c.content`;

// Hybrid search: semantic (vector) search + keyword (full-text) search, merged with RRF.
// - Vector search finds chunks with the same MEANING ("send it back" ~ "return policy").
// - Keyword search finds EXACT terms vectors can miss (order numbers, product names, error codes).
// Both queries filter by org_id first: one organization can never retrieve another's chunks.
export async function hybridSearch(
  orgId: string,
  query: string,
  embed: Embedder,
  options: SearchOptions = {},
): Promise<SearchResult[]> {
  const limit = options.limit ?? 5;
  const candidates = options.candidates ?? 20;
  const minSimilarity = options.minSimilarity ?? env.RAG_MIN_SIMILARITY;
  const knowledgeBaseId = options.knowledgeBaseId ?? null;
  const mode = options.mode ?? 'hybrid';

  const [vectorHits, keywordHits] = await Promise.all([
    mode === 'keyword'
      ? []
      : embed([query]).then(([queryEmbedding]) => vectorSearch(orgId, queryEmbedding!, knowledgeBaseId, candidates)),
    mode === 'vector' ? [] : keywordSearch(orgId, query, knowledgeBaseId, candidates),
  ]);

  // Chunks that are only vaguely similar are noise; dropping them lets the agent say
  // "I don't have that information" instead of answering from an unrelated chunk.
  const relevantVectorHits = vectorHits.filter((hit) => hit.similarity! >= minSimilarity);

  const byId = new Map<string, Candidate>();
  for (const hit of [...keywordHits, ...relevantVectorHits]) {
    byId.set(hit.chunkId, { ...byId.get(hit.chunkId), ...hit });
  }

  const scores = reciprocalRankFusion([
    relevantVectorHits.map((hit) => hit.chunkId),
    keywordHits.map((hit) => hit.chunkId),
  ]);

  return [...scores.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit)
    .map(([chunkId, score]) => {
      const { similarity, ...chunk } = byId.get(chunkId)!;
      return { ...chunk, similarity: similarity ?? null, score: Number(score.toFixed(6)) };
    });
}

async function vectorSearch(
  orgId: string,
  embedding: number[],
  knowledgeBaseId: string | null,
  limit: number,
): Promise<Candidate[]> {
  return withTransaction(async (client) => {
    // The HNSW index finds nearest vectors first and applies the WHERE filter after. With many
    // tenants that could leave fewer than `limit` rows for this org; iterative scan keeps
    // searching the index until enough rows pass the filter (pgvector 0.8+). LOCAL = this transaction only.
    await client.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`);

    // Find this org's chunks closest in meaning to the question.
    // `<=>` is pgvector's cosine DISTANCE (0 = same direction); similarity = 1 - distance.
    const { rows } = await client.query<Candidate>(
      `SELECT ${CHUNK_COLUMNS}, 1 - (c.embedding <=> $2::vector) AS similarity
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.org_id = $1
         AND ($3::uuid IS NULL OR c.knowledge_base_id = $3)
       ORDER BY c.embedding <=> $2::vector
       LIMIT $4`,
      [orgId, JSON.stringify(embedding), knowledgeBaseId, limit],
    );
    return rows.map((row) => ({ ...row, similarity: Number(row.similarity) }));
  });
}

async function keywordSearch(
  orgId: string,
  query: string,
  knowledgeBaseId: string | null,
  limit: number,
): Promise<Candidate[]> {
  const keywordQuery = toKeywordQuery(query);
  if (!keywordQuery) return [];

  // Find this org's chunks containing any of the question's words, best matches first.
  // `@@` means "matches"; ts_rank_cd scores chunks higher when more words appear close together.
  const { rows } = await pool.query<Candidate>(
    `SELECT ${CHUNK_COLUMNS}
     FROM document_chunks c
     JOIN documents d ON d.id = c.document_id,
          to_tsquery('english', $2) AS q
     WHERE c.org_id = $1
       AND ($3::uuid IS NULL OR c.knowledge_base_id = $3)
       AND c.content_tsv @@ q
     ORDER BY ts_rank_cd(c.content_tsv, q) DESC
     LIMIT $4`,
    [orgId, keywordQuery, knowledgeBaseId, limit],
  );
  return rows;
}
