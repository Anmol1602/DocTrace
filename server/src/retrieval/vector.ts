import type Database from 'better-sqlite3';
import { serializeVector, type LlmClient } from '../llm/gemini.js';
import type { ConversationScope, RetrievedChunk } from './types.js';

export async function searchVectorChunks(
  db: Database.Database,
  llm: LlmClient,
  userId: number,
  query: string,
  scope: ConversationScope,
  limit = 30
): Promise<RetrievedChunk[]> {
  if (Array.isArray(scope) && scope.length === 0) {
    return [];
  }

  const [queryVec] = await llm.embedTexts([query], 'RETRIEVAL_QUERY');
  if (!queryVec) return [];
  const vecBuf = serializeVector(queryVec);

  const scopeClause = Array.isArray(scope)
    ? `AND cv.document_id IN (${scope.map(() => '?').join(', ')})`
    : '';
  const scopeParams = Array.isArray(scope) ? scope.map((id) => BigInt(id)) : [];

  const sql = `
    WITH knn AS (
      SELECT cv.chunk_id, cv.distance
      FROM chunk_vec cv
      WHERE cv.embedding MATCH ?
        AND k = ?
        AND cv.user_id = ?
        AND cv.is_active = ?
        ${scopeClause}
    )
    SELECT
      c.id AS chunk_id,
      c.document_id,
      d.name AS document_name,
      d.version,
      c.page_start,
      c.page_end,
      c.heading,
      c.kind,
      c.text,
      knn.distance
    FROM knn
    JOIN chunks c ON c.id = knn.chunk_id AND c.user_id = ?
    JOIN documents d ON d.id = c.document_id AND d.user_id = ? AND d.status = 'ready'
    ORDER BY knn.distance ASC
  `;

  const rows = db
    .prepare(sql)
    .all(
      vecBuf,
      BigInt(limit),
      BigInt(userId),
      1n,
      ...scopeParams,
      userId,
      userId
    ) as Array<{
    chunk_id: number;
    document_id: number;
    document_name: string;
    version: number;
    page_start: number;
    page_end: number;
    heading: string;
    kind: 'text' | 'table';
    text: string;
    distance: number;
  }>;

  return rows.map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    documentName: r.document_name,
    version: r.version,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    heading: r.heading,
    kind: r.kind,
    text: r.text,
    score: Math.max(0, 1 - r.distance),
  }));
}
