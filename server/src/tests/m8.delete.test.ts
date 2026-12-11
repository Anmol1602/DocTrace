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
import { l2Normalize, type LlmClient } from '../llm/gemini.js';

function makeVec(seed: number, dim: number): number[] {
  return l2Normalize(Array.from({ length: dim }, (_, i) => (i === seed % dim ? 1 : 0.05)));
}

async function signup(baseUrl: string, email: string) {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!' }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { user: { id: number; email: string } };
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { user: body.user, cookie };
}

describe('M8: hard delete, family delete, citation redaction, and account deletion', () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let worker: IngestionWorker;

  const mockLlm: LlmClient = {
    async embedTexts(texts) {
      return texts.map(() => makeVec(9, config.geminiEmbedDim));
    },
    async generateText(opts) {
      if (opts.systemInstruction?.includes('relevance scorer')) {
        const matches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        return JSON.stringify({
          scores: matches.map((m) => ({ id: Number(m[1]), score: 0.92 })),
        });
      }
      if (opts.systemInstruction?.includes('strict document question-answering assistant')) {
        const idMatches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        const realId = Number(idMatches[0]?.[1] ?? 1);
        return JSON.stringify({
          answerable: true,
          statements: [{ text: 'The contract code is ALPHA-772.', passage_ids: [realId] }],
        });
      }
      if (opts.systemInstruction?.includes('strict fact-checking verifier')) {
        return JSON.stringify({ verdicts: [{ index: 0, supported: true }] });
      }
      return 'Document summary.';
    },
  };

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m8-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-m8',
      DATA_DIR: tmpDir,
      NODE_ENV: 'test',
      MIN_RELEVANCE: '0.45',
    });
    db = openDatabase(config.dbPath, config.geminiEmbedDim);
    worker = new IngestionWorker(db, config, mockLlm);

    const root = express();
    root.use(
      '/api',
      createApiApp(config, db, {
        onDocumentUploaded: (docId, userId) => worker.enqueue(docId, userId),
        llm: mockLlm,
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

  it('hard-deletes one document version across all tables, indexes, and disk, and marks chat citations deleted', async () => {
    const a = await signup(baseUrl, 'a@example.com');
    const b = await signup(baseUrl, 'b@example.com');

    // User A uploads v1, asks a question, gets cited answer
    const f1 = new FormData();
    f1.append('file', new Blob(['# Contract\n\nSecret code ALPHA-772.'], { type: 'text/markdown' }), 'contract.md');
    const up1 = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: a.cookie },
      body: f1,
    });
    expect(up1.status).toBe(202);
    const doc1Id = ((await up1.json()) as { document: { id: number } }).document.id;
    await worker.waitForIdle();

    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: [doc1Id] }),
    });
    const convId = ((await convRes.json()) as { conversation: { id: number } }).conversation.id;

    const askRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'What is the contract code?' }),
    });
    expect(askRes.status).toBe(200);
    await askRes.text();

    // User B cannot delete User A's document (404)
    const crossDel = await fetch(`${baseUrl}/api/documents/${doc1Id}`, {
      method: 'DELETE',
      headers: { Cookie: b.cookie },
    });
    expect(crossDel.status).toBe(404);

    // User A deletes document
    const delRes = await fetch(`${baseUrl}/api/documents/${doc1Id}`, {
      method: 'DELETE',
      headers: { Cookie: a.cookie },
    });
    expect(delRes.status).toBe(200);

    // Zero rows remain for doc1 across all tables & indexes, and zero files on disk
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM documents WHERE id = ?`).get(doc1Id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE document_id = ?`).get(doc1Id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunks_fts WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (
        db
          .prepare(`SELECT COUNT(*) AS c FROM chunk_vec WHERE user_id = ? AND document_id = ?`)
          .get(BigInt(a.user.id), BigInt(doc1Id)) as { c: number }
      ).c
    ).toBe(0);
    expect(fs.readdirSync(path.join(config.filesDir, String(a.user.id)))).toEqual([]);

    // Existing chat citations keep entry with deleted: true and empty quote
    const convDetail = (await (
      await fetch(`${baseUrl}/api/conversations/${convId}`, { headers: { Cookie: a.cookie } })
    ).json()) as {
      messages: Array<{ role: string; citations: Array<{ deleted?: boolean; quote: string }> }>;
    };
    const assistantMsg = convDetail.messages.find((m) => m.role === 'assistant')!;
    expect(assistantMsg.citations.length).toBe(1);
    expect(assistantMsg.citations[0].deleted).toBe(true);
    expect(assistantMsg.citations[0].quote).toBe('');

    // New search on deleted doc refuses
    const postDelAsk = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'ALPHA-772' }),
    });
    const postDelSse = await postDelAsk.text();
    expect(postDelSse).toContain('"refused":true');
  });

  it('deletes all versions with ?family=true and wipes everything on DELETE /api/me without affecting other users', async () => {
    const a = await signup(baseUrl, 'famA@example.com');
    const b = await signup(baseUrl, 'famB@example.com');

    // User A uploads v1 then replaces with v2
    const f1 = new FormData();
    f1.append('file', new Blob(['Version 1 text'], { type: 'text/plain' }), 'notes.txt');
    const r1 = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: a.cookie },
      body: f1,
    });
    const v1Id = ((await r1.json()) as { document: { id: number } }).document.id;
    await worker.waitForIdle();

    const f2 = new FormData();
    f2.append('file', new Blob(['Version 2 text'], { type: 'text/plain' }), 'notes.txt');
    const r2 = await fetch(`${baseUrl}/api/documents/${v1Id}/replace`, {
      method: 'POST',
      headers: { Cookie: a.cookie },
      body: f2,
    });
    const v2Id = ((await r2.json()) as { document: { id: number } }).document.id;
    await worker.waitForIdle();

    // User B also uploads a doc so we verify User B stays untouched
    const fb = new FormData();
    fb.append('file', new Blob(['User B private doc'], { type: 'text/plain' }), 'b.txt');
    await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: b.cookie },
      body: fb,
    });
    await worker.waitForIdle();

    // ?family=true removes both v1 and v2
    const famDel = await fetch(`${baseUrl}/api/documents/${v2Id}?family=true`, {
      method: 'DELETE',
      headers: { Cookie: a.cookie },
    });
    expect(famDel.status).toBe(200);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM documents WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(fs.readdirSync(path.join(config.filesDir, String(a.user.id)))).toEqual([]);

    // Upload another doc + conversation for A, then DELETE /api/me
    const f3 = new FormData();
    f3.append('file', new Blob(['Temp doc before account delete'], { type: 'text/plain' }), 'temp.txt');
    await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: a.cookie },
      body: f3,
    });
    await worker.waitForIdle();

    await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });

    const delMe = await fetch(`${baseUrl}/api/me`, {
      method: 'DELETE',
      headers: { Cookie: a.cookie },
    });
    expect(delMe.status).toBe(200);

    // Everything owned by User A is gone
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM users WHERE id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM documents WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunks_fts WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunk_vec WHERE user_id = ?`).get(BigInt(a.user.id)) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM conversations WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE user_id = ?`).get(a.user.id) as { c: number }).c
    ).toBe(0);
    expect(fs.existsSync(path.join(config.filesDir, String(a.user.id)))).toBe(false);

    // User B remains completely intact
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM documents WHERE user_id = ?`).get(b.user.id) as { c: number }).c
    ).toBe(1);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM chunk_vec WHERE user_id = ?`).get(BigInt(b.user.id)) as { c: number }).c
    ).toBe(1);
  });
});
