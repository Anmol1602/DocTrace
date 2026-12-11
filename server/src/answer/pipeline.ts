import type Database from 'better-sqlite3';
import type { AppConfig } from '../config.js';
import type { LlmClient } from '../llm/gemini.js';
import { retrieveRelevantPassages } from '../retrieval/retrieve.js';
import type { ChatHistoryTurn, ConversationScope } from '../retrieval/types.js';
import { generateStructuredAnswer } from './prompt.js';
import { REFUSAL_MESSAGE, type VerifiedAnswerResult } from './types.js';
import { verifyAnswerStatements } from './verifier.js';

export type AnswerProgressStep = 'searching' | 'reading' | 'checking';

export async function answerQuestion(
  db: Database.Database,
  llm: LlmClient,
  config: AppConfig,
  params: {
    userId: number;
    question: string;
    recentHistory?: ChatHistoryTurn[];
    scope?: ConversationScope;
    onProgress?: (step: AnswerProgressStep, label: string) => void;
  }
): Promise<VerifiedAnswerResult> {
  params.onProgress?.('searching', 'Searching your documents...');
  const retrieval = await retrieveRelevantPassages(db, llm, config, {
    userId: params.userId,
    question: params.question,
    recentHistory: params.recentHistory,
    scope: params.scope,
  });

  if (retrieval.refused || retrieval.passages.length === 0) {
    return {
      content: REFUSAL_MESSAGE,
      citations: [],
      refused: true,
    };
  }

  params.onProgress?.('reading', 'Reading passages and drafting answer...');
  const rawAnswer = await generateStructuredAnswer(
    llm,
    retrieval.standaloneQuery || params.question,
    retrieval.passages
  );

  params.onProgress?.('checking', 'Checking citations and verifying claims...');
  return verifyAnswerStatements(llm, rawAnswer, retrieval.passages, {
    genModel: config.geminiGenModel,
  });
}
