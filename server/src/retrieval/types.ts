import type { ChunkKind } from '../ingest/types.js';

export type ConversationScope = 'all' | number[];

export interface ChatHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface RetrievedChunk {
  chunkId: number;
  documentId: number;
  documentName: string;
  version: number;
  pageStart: number;
  pageEnd: number;
  heading: string;
  kind: ChunkKind;
  text: string;
  score: number;
}

export interface RetrievalResult {
  standaloneQuery: string;
  refused: boolean;
  bestScore: number;
  passages: RetrievedChunk[];
}
