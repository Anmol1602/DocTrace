import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../config.js';
import { openDatabase } from '../db/connection.js';
import { createApiApp } from '../app.js';
import { loginRateLimiter, signupRateLimiter } from '../auth/rateLimit.js';
import { IngestionWorker } from '../ingest/worker.js';
import { l2Normalize, serializeVector, type LlmClient } from '../llm/gemini.js';

function makeDeterministicVector(seed: number, dim: number): number[] {
  const raw = Array.from({ length: dim }, (_, i) => Math.sin(seed * 13.37 + i * 0.17));
  return l2Normalize(raw);
}

async function signupUser(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!' }),
  });
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function uploadTextDoc(
  baseUrl: string,
  cookie: string,
  name: string,
  content: string,
  urlPath = '/api/documents'
) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/markdown' }), name);
  return fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form,
  });
}

describe('M4: embedding, background indexing, transactional versioning, and failure recovery', () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let worker: IngestionWorker;
  let embeddedInputs: string[];
  let shouldFailEmbed: boolean;
  let beforeCommitGate: (() => Promise<void>) | null;

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    embeddedInputs = [];
    shouldFailEmbed = false;
    beforeCommitGate = null;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m4-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-m4',
      DATA_DIR: tmpDir,
      NODE_ENV: 'test',
    });
    db = openDatabase(config.dbPath, config.geminiEmbedDim);

    const mockLlm: LlmClient = {
      async embedTexts(texts) {
        if (shouldFailEmbed) {
          throw new Error('Simulated Gemini embedding failure');
        }
        embeddedInputs.push(...texts);
        return texts.map((t) => makeDeterministicVector(t.length + t.charCodeAt(0), config.geminiEmbedDim));
      },
      async generateText() {
        return 'Concise factual summary of the uploaded policy document.';
      },
    };

    worker = new IngestionWorker(db, config, mockLlm, {
      onBeforeCommit: async () => {
        if (beforeCommitGate) {
          await beforeCommitGate();
        }
      },
    });

    const root = express();
    root.use(
      '/api',
      createApiApp(config, db, {
        onDocumentUploaded: (docId, userId) => worker.enqueue(docId, userId),
      })
    );
    const server = http.createServer(root);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    await worker.waitForIdle();
    await closeServer();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('indexes chunks with doc name + heading prefix, keeps old version live while new processes, and archives atomically', async () => {
    const cookie = await signupUser(baseUrl, 'ver@example.com');

    // Upload v1
    const r1 = await uploadTextDoc(
      baseUrl,
      cookie,
      'handbook.md',
      '# Leave Policy\n\nAnnual leave is 15 days per year.'
    );
    expect(r1.status).toBe(202);
    const v1 = ((await r1.json()) as { document: { id: number } }).document;
    await worker.waitForIdle();

    expect(embeddedInputs.length).toBe(1);
    expect(embeddedInputs[0]).toContain('Document: handbook.md');
    expect(embeddedInputs[0]).toContain('Section: Leave Policy');

    // Verify v1 is ready and active in chunk_vec
    const qVec = serializeVector(makeDeterministicVector(42, config.geminiEmbedDim));
    const v1ActiveHits = db
      .prepare(
        `SELECT chunk_id, document_id, is_active
         FROM chunk_vec
         WHERE embedding MATCH ? AND k = 10 AND user_id = ? AND is_active = ?`
      )
      .all(qVec, 1n, 1n) as Array<{ chunk_id: number; document_id: number; is_active: number }>;
    expect(v1ActiveHits.length).toBe(1);
    expect(v1ActiveHits[0].document_id).toBe(v1.id);

    // Pause v2 right before commit to observe in-flight behavior
    let releaseCommit!: () => void;
    let enteredCommit!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredCommit = resolve;
    });
    beforeCommitGate = () => {
      enteredCommit();
      return new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
    };

    const r2 = await uploadTextDoc(
      baseUrl,
      cookie,
      'handbook.md',
      '# Leave Policy\n\nAnnual leave is 22 days per year.',
      `/api/documents/${v1.id}/replace`
    );
    expect(r2.status).toBe(202);
    const v2 = ((await r2.json()) as { document: { id: number; version: number } }).document;
    expect(v2.version).toBe(2);

    await enteredPromise;

    // While v2 is still processing: v1 MUST still be ready & is_active=1; v2 has 0 chunks
    const docsDuring = await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookie } })
    ).json() as { documents: Array<{ id: number; status: string }> };
    expect(docsDuring.documents.find((d) => d.id === v1.id)?.status).toBe('ready');
    expect(docsDuring.documents.find((d) => d.id === v2.id)?.status).toBe('processing');

    const hitsDuring = db
      .prepare(
        `SELECT chunk_id, document_id FROM chunk_vec
         WHERE embedding MATCH ? AND k = 10 AND user_id = ? AND is_active = ?`
      )
      .all(qVec, 1n, 1n) as Array<{ chunk_id: number; document_id: number }>;
    expect(hitsDuring.map((h) => h.document_id)).toEqual([v1.id]);

    // Release commit and wait for worker completion
    beforeCommitGate = null;
    releaseCommit();
    await worker.waitForIdle();

    // After v2 commits: v1 is archived & is_active=0; v2 is ready & is_active=1
    const docsAfter = await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookie } })
    ).json() as { documents: Array<{ id: number; status: string; summary: string | null }> };
    expect(docsAfter.documents.find((d) => d.id === v1.id)?.status).toBe('archived');
    const v2Row = docsAfter.documents.find((d) => d.id === v2.id);
    expect(v2Row?.status).toBe('ready');
    expect(v2Row?.summary).toContain('Concise factual summary');

    const v1VecRow = db
      .prepare(`SELECT is_active FROM chunk_vec WHERE user_id = ? AND document_id = ?`)
      .get(1n, BigInt(v1.id)) as { is_active: number };
    expect(v1VecRow.is_active).toBe(0);

    const hitsAfter = db
      .prepare(
        `SELECT chunk_id, document_id FROM chunk_vec
         WHERE embedding MATCH ? AND k = 10 AND user_id = ? AND is_active = ?`
      )
      .all(qVec, 1n, 1n) as Array<{ chunk_id: number; document_id: number }>;
    expect(hitsAfter.map((h) => h.document_id)).toEqual([v2.id]);
  });

  it('leaves old version live and marks new version failed when ingestion fails midway', async () => {
    const cookie = await signupUser(baseUrl, 'fail@example.com');

    const r1 = await uploadTextDoc(baseUrl, cookie, 'spec.md', '# Spec\n\nStable version one.');
    expect(r1.status).toBe(202);
    const v1 = ((await r1.json()) as { document: { id: number } }).document;
    await worker.waitForIdle();

    // Force failure during v2 embedding
    shouldFailEmbed = true;
    const r2 = await uploadTextDoc(
      baseUrl,
      cookie,
      'spec.md',
      '# Spec\n\nBroken version two.',
      `/api/documents/${v1.id}/replace`
    );
    expect(r2.status).toBe(202);
    const v2 = ((await r2.json()) as { document: { id: number } }).document;
    await worker.waitForIdle();

    const docsRes = await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookie } })
    ).json() as { documents: Array<{ id: number; status: string; error: string | null }> };

    expect(docsRes.documents.find((d) => d.id === v1.id)?.status).toBe('ready');
    const failedDoc = docsRes.documents.find((d) => d.id === v2.id);
    expect(failedDoc?.status).toBe('failed');
    expect(failedDoc?.error).toContain('Simulated Gemini embedding failure');

    // v2 left zero chunks, FTS rows, or vectors; v1 remains active
    const v2ChunkCount = (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM chunks WHERE user_id = ? AND document_id = ?`)
        .get(1, v2.id) as { cnt: number }
    ).cnt;
    expect(v2ChunkCount).toBe(0);

    const v1VecRow = db
      .prepare(`SELECT is_active FROM chunk_vec WHERE user_id = ? AND document_id = ?`)
      .get(1n, BigInt(v1.id)) as { is_active: number };
    expect(v1VecRow.is_active).toBe(1);

    // Retry the failed document after transient issue clears -> succeeds (202) and transitions to ready
    shouldFailEmbed = false;
    const retryRes = await fetch(`${baseUrl}/api/documents/${v2.id}/retry`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(retryRes.status).toBe(202);
    await worker.waitForIdle();

    const docsAfterRetry = (await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: number; status: string }> };
    expect(docsAfterRetry.documents.find((d) => d.id === v1.id)?.status).toBe('archived');
    expect(docsAfterRetry.documents.find((d) => d.id === v2.id)?.status).toBe('ready');
  });
});
