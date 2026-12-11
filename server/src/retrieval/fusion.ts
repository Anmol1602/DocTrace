import type { RetrievedChunk } from './types.js';

export function reciprocalRankFusion(
  vectorHits: RetrievedChunk[],
  keywordHits: RetrievedChunk[],
  rrfK = 60,
  topN = 15
): RetrievedChunk[] {
  const byChunkId = new Map<number, { chunk: RetrievedChunk; rrfScore: number }>();

  const accumulate = (list: RetrievedChunk[]) => {
    for (let i = 0; i < list.length; i++) {
      const hit = list[i];
      const rank = i + 1;
      const contrib = 1 / (rrfK + rank);
      const existing = byChunkId.get(hit.chunkId);
      if (existing) {
        existing.rrfScore += contrib;
      } else {
        byChunkId.set(hit.chunkId, { chunk: hit, rrfScore: contrib });
      }
    }
  };

  accumulate(vectorHits);
  accumulate(keywordHits);

  return [...byChunkId.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, topN)
    .map((entry) => ({
      ...entry.chunk,
      score: entry.rrfScore,
    }));
}
