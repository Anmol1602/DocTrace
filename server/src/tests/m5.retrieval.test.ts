import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../config.js';
import { openDatabase } from '../db/connection.js';
import { IngestionWorker } from '../ingest/worker.js';
import { writeUserFile } from '../documents/storage.js';
import { l2Normalize, type LlmClient } from '../llm/gemini.js';
import { retrieveRelevantPassages } from '../retrieval/retrieve.js';

function flatVector(seed: number, dim: number): number[] {
  const arr = Array.from({ length: dim }, (_, i) => (i === seed % dim ? 1 : 0.01));
  return l2Normalize(arr);
}

describe('M5: hybrid retrieval, RRF, rerank, scope/archive isolation, and refusal threshold', () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;
  let userA: number;
  let userB: number;
  let docV1Id: number;
  let docV2Id: number;
  let docOutOfScopeId: number;
  let rerankBehavior: 'match' | 'low';

  const mockLlm: LlmClient = {
    async embedTexts(texts, taskType) {
      // Deliberately give query an orthogonal vector to chunk text so keyword search must rescue exact terms
      if (taskType === 'RETRIEVAL_QUERY') {
        return texts.map(() => flatVector(700, config.geminiEmbedDim));
      }
      return texts.map((_, idx) => flatVector(idx + 1, config.geminiEmbedDim));
    },
    async generateText(opts) {
      if (opts.systemInstruction?.includes('Rewrite the latest user question')) {
        return 'What is the penalty in Clause 4.2.1 of the Vendor SLA?';
      }
      if (opts.systemInstruction?.includes('relevance scorer')) {
        const matches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        const scores = matches.map((m) => ({
          id: Number(m[1]),
          score: rerankBehavior === 'low' ? 0.12 : 0.92,
        }));
        return JSON.stringify({ scores });
      }
      return 'Summary of document.';
    },
  };

  async function addReadyDoc(
    userId: number,
    familyId: string,
    name: string,
    content: string,
    replaceOld = false
  ): Promise<number> {
    const buf = Buffer.from(content, 'utf8');
    const key = writeUserFile(config.filesDir, userId, '.md', buf);
    const maxVer = replaceOld
      ? (
          db
            .prepare(`SELECT COALESCE(MAX(version), 0) AS m FROM documents WHERE user_id = ? AND family_id = ?`)
            .get(userId, familyId) as { m: number }
        ).m
      : 0;
    const res = db
      .prepare(
        `INSERT INTO documents (user_id, family_id, name, version, status, sha256, mime, size_bytes, storage_key, page_count)
         VALUES (?, ?, ?, ?, 'processing', ?, 'text/markdown', ?, ?, 1)`
      )
      .run(userId, familyId, name, maxVer + 1, `${familyId}-${maxVer + 1}-${name}`, buf.length, key);
    const docId = Number(res.lastInsertRowid);
    const worker = new IngestionWorker(db, config, mockLlm);
    worker.enqueue(docId, userId);
    await worker.waitForIdle();
    return docId;
  }

  beforeEach(async () => {
    rerankBehavior = 'match';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m5-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-m5',
      DATA_DIR: tmpDir,
      NODE_ENV: 'test',
      MIN_RELEVANCE: '0.45',
    });
    db = openDatabase(config.dbPath, config.geminiEmbedDim);

    userA = Number(
      db.prepare(`INSERT INTO users (email, password_hash) VALUES ('a@ex.com', 'x')`).run()
        .lastInsertRowid
    );
    userB = Number(
      db.prepare(`INSERT INTO users (email, password_hash) VALUES ('b@ex.com', 'x')`).run()
        .lastInsertRowid
    );

    docV1Id = await addReadyDoc(
      userA,
      'fam-sla',
      'vendor-sla.md',
      '# Vendor SLA\n\nClause 4.2.1 specifies an archaic penalty of $999 per outage.'
    );
    docV2Id = await addReadyDoc(
      userA,
      'fam-sla',
      'vendor-sla.md',
      '# Vendor SLA\n\nClause 4.2.1 specifies a service credit of $4,250 per outage.',
      true
    );
    docOutOfScopeId = await addReadyDoc(
      userA,
      'fam-other',
      'other.md',
      '# Other Policy\n\nClause 4.2.1 in other doc mentions $100 fee.'
    );
    await addReadyDoc(
      userB,
      'fam-b',
      'secret-b.md',
      '# Secret B\n\nClause 4.2.1 confidential user B figure is $88,000.'
    );
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('finds exact clause numbers via FTS5 even when embeddings miss, and excludes archived, out-of-scope, and other-user chunks', async () => {
    const res = await retrieveRelevantPassages(db, mockLlm, config, {
      userId: userA,
      question: 'What does it say about the penalty?',
      recentHistory: [{ role: 'user', content: 'Tell me about Clause 4.2.1 in Vendor SLA' }],
      scope: [docV2Id],
    });

    expect(res.refused).toBe(false);
    expect(res.standaloneQuery).toContain('Clause 4.2.1');
    expect(res.passages.length).toBe(1);
    expect(res.passages[0].documentId).toBe(docV2Id);
    expect(res.passages[0].version).toBe(2);
    expect(res.passages[0].text).toContain('$4,250');

    // Archived docV1, out-of-scope docOutOfScopeId, and userB's doc must NEVER appear
    expect(res.passages.some((p) => p.documentId === docV1Id)).toBe(false);
    expect(res.passages.some((p) => p.documentId === docOutOfScopeId)).toBe(false);
    expect(res.passages.some((p) => p.text.includes('$88,000'))).toBe(false);
  });

  it('refuses without returning passages when best rerank score is below MIN_RELEVANCE or nothing matches', async () => {
    rerankBehavior = 'low';
    const lowScoreRes = await retrieveRelevantPassages(db, mockLlm, config, {
      userId: userA,
      question: 'Clause 4.2.1',
      scope: 'all',
    });
    expect(lowScoreRes.refused).toBe(true);
    expect(lowScoreRes.bestScore).toBeLessThan(config.minRelevance);
    expect(lowScoreRes.passages).toEqual([]);

    const emptyScopeRes = await retrieveRelevantPassages(db, mockLlm, config, {
      userId: userA,
      question: 'Clause 4.2.1',
      scope: [],
    });
    expect(emptyScopeRes.refused).toBe(true);
    expect(emptyScopeRes.passages).toEqual([]);
  });
});
