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

function sameVec(dim: number): number[] {
  return l2Normalize(Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0.05)));
}

async function signup(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!' }),
  });
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

describe('Required test: cross-user isolation across all routes and retrieval', () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let worker: IngestionWorker;

  const mockLlm: LlmClient = {
    async embedTexts(texts) {
      // Every document and query gets the exact same vector so ONLY user_id SQL filtering separates them
      return texts.map(() => sameVec(config.geminiEmbedDim));
    },
    async generateText(opts) {
      if (opts.systemInstruction?.includes('relevance scorer')) {
        const matches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        return JSON.stringify({
          scores: matches.map((m) => ({ id: Number(m[1]), score: 0.99 })),
        });
      }
      if (opts.systemInstruction?.includes('strict document question-answering assistant')) {
        const matches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        if (matches.length === 0) {
          return JSON.stringify({ answerable: false, statements: [] });
        }
        return JSON.stringify({
          answerable: true,
          statements: [{ text: 'Found inside user passages.', passage_ids: [Number(matches[0][1])] }],
        });
      }
      if (opts.systemInstruction?.includes('strict fact-checking verifier')) {
        return JSON.stringify({ verdicts: [{ index: 0, supported: true }] });
      }
      return 'Summary.';
    },
  };

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-iso-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-iso',
      DATA_DIR: tmpDir,
      NODE_ENV: 'test',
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

  it('prevents User B from accessing User A documents, files, searches, citations, or conversations', async () => {
    const cookieA = await signup(baseUrl, 'alice-iso@example.com');
    const cookieB = await signup(baseUrl, 'bob-iso@example.com');

    // User A uploads a confidential file
    const formA = new FormData();
    formA.append(
      'file',
      new Blob(['Project Apollo launch code is TITAN-9091.'], { type: 'text/plain' }),
      'apollo-secret.txt'
    );
    const upA = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: cookieA },
      body: formA,
    });
    expect(upA.status).toBe(202);
    const docAId = ((await upA.json()) as { document: { id: number } }).document.id;
    await worker.waitForIdle();

    // User A creates a conversation and asks a question
    const convARes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    const convAId = ((await convARes.json()) as { conversation: { id: number } }).conversation.id;
    await (
      await fetch(`${baseUrl}/api/conversations/${convAId}/messages`, {
        method: 'POST',
        headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'TITAN-9091' }),
      })
    ).text();

    // User B lists documents -> empty
    const listB = (await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookieB } })
    ).json()) as { documents: unknown[] };
    expect(listB.documents).toEqual([]);

    // User B tries to access User A's file, replace it, or delete it -> all return 404 (not 403)
    expect(
      (await fetch(`${baseUrl}/api/documents/${docAId}/file`, { headers: { Cookie: cookieB } })).status
    ).toBe(404);

    const replaceForm = new FormData();
    replaceForm.append('file', new Blob(['hijack'], { type: 'text/plain' }), 'hijack.txt');
    expect(
      (
        await fetch(`${baseUrl}/api/documents/${docAId}/replace`, {
          method: 'POST',
          headers: { Cookie: cookieB },
          body: replaceForm,
        })
      ).status
    ).toBe(404);

    expect(
      (await fetch(`${baseUrl}/api/documents/${docAId}`, { method: 'DELETE', headers: { Cookie: cookieB } })).status
    ).toBe(404);

    // User B tries to read, message, or delete User A's conversation -> 404
    expect(
      (await fetch(`${baseUrl}/api/conversations/${convAId}`, { headers: { Cookie: cookieB } })).status
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/conversations/${convAId}`, {
          method: 'DELETE',
          headers: { Cookie: cookieB },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/conversations/${convAId}/messages`, {
          method: 'POST',
          headers: { Cookie: cookieB, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'TITAN-9091' }),
        })
      ).status
    ).toBe(404);

    // User B cannot scope a conversation to User A's docId -> 404
    const scopedToA = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: cookieB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: [docAId] }),
    });
    expect(scopedToA.status).toBe(404);

    // User B uploads their own innocuous doc, then searches for User A's exact keyword "TITAN-9091"
    const formB = new FormData();
    formB.append('file', new Blob(['Bob lunch menu: sandwiches.'], { type: 'text/plain' }), 'lunch.txt');
    await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: cookieB },
      body: formB,
    });
    await worker.waitForIdle();

    const convBRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: cookieB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    const convBId = ((await convBRes.json()) as { conversation: { id: number } }).conversation.id;

    const sseB = await (
      await fetch(`${baseUrl}/api/conversations/${convBId}/messages`, {
        method: 'POST',
        headers: { Cookie: cookieB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'What is TITAN-9091?' }),
      })
    ).text();

    expect(sseB).not.toContain('Project Apollo');
    expect(sseB).not.toContain('apollo-secret.txt');
    expect(sseB).not.toContain(`"document_id":${docAId}`);
    const assistantChunk = sseB.split('event: message')[1] ?? '';
    expect(assistantChunk).not.toContain('TITAN-9091');
  });
});
