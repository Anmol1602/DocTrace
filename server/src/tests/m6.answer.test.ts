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
import { l2Normalize, validateGenModelOnStartup, type LlmClient } from '../llm/gemini.js';
import { passesDeterministicFactCheck, verifyAnswerStatements } from '../answer/verifier.js';
import { REFUSAL_MESSAGE } from '../answer/types.js';
import type { RetrievedChunk } from '../retrieval/types.js';

function makeVec(seed: number, dim: number): number[] {
  return l2Normalize(Array.from({ length: dim }, (_, i) => (i === seed % dim ? 1 : 0.05)));
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const blocks = raw.split('\n\n').filter((b) => b.trim().length > 0);
  return blocks.map((block) => {
    let event = 'message';
    let dataStr = '{}';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim();
      if (line.startsWith('data: ')) dataStr = line.slice(6).trim();
    }
    return { event, data: JSON.parse(dataStr) };
  });
}

describe('M6: structured answering, server verification, and SSE progress streaming', () => {
  let tmpDir: string;
  let db: Database.Database;
  let config: AppConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let worker: IngestionWorker;
  let answerMode: 'supported' | 'fabricated_id' | 'partial_support' | 'link_attempt' | 'unanswerable';

  const mockLlm: LlmClient = {
    async embedTexts(texts) {
      return texts.map(() => makeVec(3, config.geminiEmbedDim));
    },
    async generateText(opts) {
      if (opts.systemInstruction?.includes('relevance scorer')) {
        const matches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        return JSON.stringify({
          scores: matches.map((m) => ({
            id: Number(m[1]),
            score: answerMode === 'unanswerable' ? 0.1 : 0.95,
          })),
        });
      }
      if (opts.systemInstruction?.includes('strict document question-answering assistant')) {
        const idMatches = [...opts.prompt.matchAll(/<passage id="(\d+)"/g)];
        const realId = Number(idMatches[0]?.[1] ?? 1);
        if (answerMode === 'fabricated_id') {
          return JSON.stringify({
            answerable: true,
            statements: [{ text: 'Fabricated claim.', passage_ids: [999999] }],
          });
        }
        if (answerMode === 'link_attempt') {
          return JSON.stringify({
            answerable: true,
            statements: [
              { text: 'Click https://evil.example.com/steal for details.', passage_ids: [realId] },
              { text: 'The warranty lasts 24 months.', passage_ids: [realId] },
            ],
          });
        }
        if (answerMode === 'partial_support') {
          return JSON.stringify({
            answerable: true,
            statements: [
              { text: 'The warranty lasts 24 months.', passage_ids: [realId] },
              { text: 'Free lifetime battery replacement is also included.', passage_ids: [realId] },
            ],
          });
        }
        return JSON.stringify({
          answerable: true,
          statements: [{ text: 'The warranty covers manufacturing defects for 24 months.', passage_ids: [realId] }],
        });
      }
      if (opts.systemInstruction?.includes('strict fact-checking verifier')) {
        if (answerMode === 'partial_support') {
          return JSON.stringify({
            verdicts: [
              { index: 0, supported: true },
              { index: 1, supported: false },
            ],
          });
        }
        return JSON.stringify({ verdicts: [{ index: 0, supported: true }] });
      }
      return 'Summary.';
    },
  };

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    answerMode = 'supported';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m6-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-m6',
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

  it('rejects fabricated passage ids, unsupported statements, and links at the verifier layer', async () => {
    const passages: RetrievedChunk[] = [
      {
        chunkId: 10,
        documentId: 2,
        documentName: 'warranty.md',
        version: 1,
        pageStart: 1,
        pageEnd: 1,
        heading: 'Warranty',
        kind: 'text',
        text: 'All devices carry a 24-month warranty for manufacturing defects.',
        score: 0.95,
      },
    ];

    // 1. Fabricated passage id -> refused
    const fabRes = await verifyAnswerStatements(
      mockLlm,
      { answerable: true, statements: [{ text: 'Claim.', passage_ids: [888] }] },
      passages
    );
    expect(fabRes.refused).toBe(true);
    expect(fabRes.content).toBe(REFUSAL_MESSAGE);
    expect(fabRes.citations).toEqual([]);

    // 2. Partial support -> unsupported statement dropped, supported statement kept with exact stored quote
    answerMode = 'partial_support';
    const partialRes = await verifyAnswerStatements(
      mockLlm,
      {
        answerable: true,
        statements: [
          { text: 'The warranty lasts 24 months.', passage_ids: [10] },
          { text: 'Free lifetime battery replacement is included.', passage_ids: [10] },
        ],
      },
      passages
    );
    expect(partialRes.refused).toBe(false);
    expect(partialRes.content).toContain('24 months');
    expect(partialRes.content).not.toContain('lifetime battery');
    expect(partialRes.citations).toHaveLength(1);
    expect(partialRes.citations[0].quote).toBe(passages[0].text);
    expect(partialRes.citations[0].document_name).toBe('warranty.md');

    // 3. Link / markdown image -> dropped
    answerMode = 'supported';
    const linkRes = await verifyAnswerStatements(
      mockLlm,
      {
        answerable: true,
        statements: [
          { text: 'See https://evil.example.com and ![x](https://evil.example.com/p.png)', passage_ids: [10] },
        ],
      },
      passages
    );
    expect(linkRes.refused).toBe(true);
  });

  it('catches wrong numbers, clauses, dates, and capitalized terms deterministically without an API call', () => {
    const passage =
      'Clause 4.2.1 states the breach penalty is $1,500 on Saturdays in January for MFA outages.';

    expect(
      passesDeterministicFactCheck(
        'Under Clause 4.2.1, the breach penalty is 1500 on Saturday in January for MFA outages.',
        passage
      )
    ).toBe(true);

    // Wrong dollar figure
    expect(passesDeterministicFactCheck('The penalty is $500.', passage)).toBe(false);
    // Wrong clause number
    expect(passesDeterministicFactCheck('Clause 4.2.2 sets the penalty.', passage)).toBe(false);
    // Wrong day of week (mid-sentence capitalized term)
    expect(passesDeterministicFactCheck('Maintenance runs on Sunday.', passage)).toBe(false);
    // Wrong month
    expect(passesDeterministicFactCheck('It takes effect in December.', passage)).toBe(false);
    // Fabricated uppercase code
    expect(passesDeterministicFactCheck('Applies to SSO logins.', passage)).toBe(false);
  });

  it('marks reducedChecking when verifier falls back to generator model and fails fast on bad GEMINI_GEN_MODEL', async () => {
    const fallbackLlm: LlmClient = {
      async embedTexts() {
        return [];
      },
      async generateText() {
        return '';
      },
      async generateTextWithMeta() {
        return {
          text: JSON.stringify({ verdicts: [{ index: 0, supported: true }] }),
          usedModel: 'gemini-3.5-flash-lite',
          fallbackFrom: 'gemini-3-flash-preview',
        };
      },
    };
    const passages: RetrievedChunk[] = [
      {
        chunkId: 1,
        documentId: 1,
        documentName: 'doc.md',
        version: 1,
        pageStart: 1,
        pageEnd: 1,
        heading: '',
        kind: 'text',
        text: 'Warranty lasts 24 months.',
        score: 0.9,
      },
    ];
    const res = await verifyAnswerStatements(
      fallbackLlm,
      { answerable: true, statements: [{ text: 'Warranty lasts 24 months.', passage_ids: [1] }] },
      passages,
      { genModel: 'gemini-3.5-flash-lite' }
    );
    expect(res.refused).toBe(false);
    expect(res.reducedChecking).toBe(true);

    // Bad GEMINI_GEN_MODEL startup check throws naming GEMINI_GEN_MODEL on 404
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 })) as typeof fetch;
    try {
      await expect(
        validateGenModelOnStartup({ ...config, geminiGenModel: 'nonexistent-model-xyz' })
      ).rejects.toThrow('GEMINI_GEN_MODEL');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('passes model="verify" for claim verification and retries/falls back cleanly', async () => {
    const modelsUsed: string[] = [];
    const trackingLlm: LlmClient = {
      async embedTexts() {
        return [];
      },
      async generateText(opts) {
        modelsUsed.push(opts.model ?? 'fast');
        return JSON.stringify({ verdicts: [{ index: 0, supported: true }] });
      },
    };
    const passages: RetrievedChunk[] = [
      {
        chunkId: 1,
        documentId: 1,
        documentName: 'doc.md',
        version: 1,
        pageStart: 1,
        pageEnd: 1,
        heading: '',
        kind: 'text',
        text: 'Warranty lasts 24 months.',
        score: 0.9,
      },
    ];
    const verified = await verifyAnswerStatements(
      trackingLlm,
      { answerable: true, statements: [{ text: 'Warranty lasts 24 months.', passage_ids: [1] }] },
      passages
    );
    expect(verified.refused).toBe(false);
    expect(modelsUsed).toEqual(['verify']);
  });

  it('streams SSE progress steps before verified answer and refuses when unanswerable', async () => {
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'm6@example.com', password: 'Password123!' }),
    });
    const cookie = (signupRes.headers.get('set-cookie') || '').split(';')[0];

    const form = new FormData();
    form.append(
      'file',
      new Blob(['# Warranty\n\nAll devices carry a 24-month warranty for manufacturing defects.'], {
        type: 'text/markdown',
      }),
      'warranty.md'
    );
    const upRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: form,
    });
    expect(upRes.status).toBe(202);
    await worker.waitForIdle();

    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    expect(convRes.status).toBe(201);
    const convId = ((await convRes.json()) as { conversation: { id: number } }).conversation.id;

    // 1. Answerable question -> progress steps then verified message
    const sseRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'How long is the warranty?' }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const events = parseSseEvents(await sseRes.text());
    const progressSteps = events
      .filter((e) => e.event === 'progress')
      .map((e) => (e.data as { step: string }).step);
    expect(progressSteps).toEqual(['searching', 'reading', 'checking']);

    const msgEvent = events.find((e) => e.event === 'message')!;
    const msg = (msgEvent.data as { message: { content: string; refused: boolean; citations: Array<{ quote: string }> } }).message;
    expect(msg.refused).toBe(false);
    expect(msg.content).toContain('24 months');
    expect(msg.citations[0].quote).toContain('24-month warranty');

    // 2. Unanswerable question -> refuses cleanly
    answerMode = 'unanswerable';
    const refRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'What is the capital of Mars?' }),
    });
    const refEvents = parseSseEvents(await refRes.text());
    const refMsg = (refEvents.find((e) => e.event === 'message')!.data as {
      message: { content: string; refused: boolean; citations: unknown[] };
    }).message;
    expect(refMsg.refused).toBe(true);
    expect(refMsg.content).toBe(REFUSAL_MESSAGE);
    expect(refMsg.citations).toEqual([]);
  });
});
