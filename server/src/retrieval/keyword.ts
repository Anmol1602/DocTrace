import type Database from 'better-sqlite3';
import type { ConversationScope, RetrievedChunk } from './types.js';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'how', 'i', 'if', 'in', 'into', 'is',
  'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'their',
  'them', 'then', 'there', 'these', 'they', 'this', 'to', 'us', 'was', 'we',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'you',
  'your',
]);

export function buildFtsQuery(rawQuery: string): string | null {
  const matches = rawQuery.match(/[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*/g) ?? [];
  if (matches.length === 0) return null;

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tok of matches) {
    const lower = tok.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(tok);
    }
  }

  const nonStop = unique.filter((t) => !STOP_WORDS.has(t.toLowerCase()));
  const selected = (nonStop.length > 0 ? nonStop : unique).slice(0, 16);
  if (selected.length === 0) return null;

  return selected.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

export function searchKeywordChunks(
  db: Database.Database,
  userId: number,
  query: string,
  scope: ConversationScope,
  limit = 30
): RetrievedChunk[] {
  if (Array.isArray(scope) && scope.length === 0) {
    return [];
  }

  const ftsQuery = buildFtsQuery(query);
  if (!ftsQuery) {
    return [];
  }

  const scopeClause = Array.isArray(scope)
    ? `AND d.id IN (${scope.map(() => '?').join(', ')})`
    : '';
  const scopeParams = Array.isArray(scope) ? scope : [];

  const sql = `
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
      bm25(chunks_fts, 1.0, 1.5) AS bm25_score
    FROM chunks_fts
    JOIN chunks c ON c.id = chunks_fts.chunk_id AND c.user_id = ?
    JOIN documents d ON d.id = c.document_id AND d.user_id = ? AND d.status = 'ready'
    WHERE chunks_fts MATCH ?
      AND chunks_fts.user_id = ?
      ${scopeClause}
    ORDER BY bm25_score ASC
    LIMIT ?
  `;

  const rows = db
    .prepare(sql)
    .all(userId, userId, ftsQuery, userId, ...scopeParams, limit) as Array<{
    chunk_id: number;
    document_id: number;
    document_name: string;
    version: number;
    page_start: number;
    page_end: number;
    heading: string;
    kind: 'text' | 'table';
    text: string;
    bm25_score: number;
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
    score: 1 / (1 + Math.max(0, -r.bm25_score === 0 ? 1 : 0) + Math.exp(r.bm25_score)),
  }));
}
