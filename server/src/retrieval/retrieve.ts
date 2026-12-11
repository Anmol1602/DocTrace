import type Database from 'better-sqlite3';
import type { AppConfig } from '../config.js';
import type { LlmClient } from '../llm/gemini.js';
import { rewriteFollowUpQuery } from './rewrite.js';
import { searchVectorChunks } from './vector.js';
import { searchKeywordChunks } from './keyword.js';
import { reciprocalRankFusion } from './fusion.js';
import { rerankPassages } from './rerank.js';
import type { ChatHistoryTurn, ConversationScope, RetrievalResult } from './types.js';

export async function retrieveRelevantPassages(
  db: Database.Database,
  llm: LlmClient,
  config: AppConfig,
  params: {
    userId: number;
    question: string;
    recentHistory?: ChatHistoryTurn[];
    scope?: ConversationScope;
  }
): Promise<RetrievalResult> {
  const scope: ConversationScope = params.scope ?? 'all';
  const standaloneQuery = await rewriteFollowUpQuery(
    llm,
    params.question,
    params.recentHistory ?? []
  );

  const [vectorHits, keywordHits] = await Promise.all([
    searchVectorChunks(db, llm, params.userId, standaloneQuery, scope, 30),
    Promise.resolve(searchKeywordChunks(db, params.userId, standaloneQuery, scope, 30)),
  ]);

  const fused = reciprocalRankFusion(vectorHits, keywordHits, 60, 15);
  if (fused.length === 0) {
    return {
      standaloneQuery,
      refused: true,
      bestScore: 0,
      passages: [],
    };
  }

  const reranked = await rerankPassages(llm, standaloneQuery, fused, 8);
  const bestScore = reranked[0]?.score ?? 0;

  if (bestScore < config.minRelevance) {
    return {
      standaloneQuery,
      refused: true,
      bestScore,
      passages: [],
    };
  }

  // Keep passages above a soft floor (or at least the top 6-8 when bestScore passes)
  const kept = reranked.filter((p, idx) => idx < 6 || p.score >= config.minRelevance * 0.7);
  return {
    standaloneQuery,
    refused: false,
    bestScore,
    passages: kept.slice(0, 8),
  };
}
