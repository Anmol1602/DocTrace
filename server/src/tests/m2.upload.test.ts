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
import { sanitizeOriginalFilename } from '../documents/validation.js';
import { resolveUserFilePath } from '../documents/storage.js';
import { buildSimpleDocx, buildSimplePdf } from './helpers/fixtures.js';

async function signupUser(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!' }),
  });
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function uploadFile(
  baseUrl: string,
  cookie: string,
  filename: string,
  content: Buffer,
  mime: string,
  urlPath = '/api/documents'
) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(content)], { type: mime }), filename);
  return fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form,
  });
}

describe('M2: upload, magic-byte validation, limits, deduplication and isolation', () => {
  let tmpDir: string;
  let db: Database.Database;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let config: AppConfig;

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m2-'));
    config = loadConfig({
      GEMINI_API_KEY: 'test-key-not-used-in-m2',
      DATA_DIR: tmpDir,
      NODE_ENV: 'test',
      MAX_UPLOAD_MB: '1',
      MAX_PDF_PAGES: '2',
    });
    db = openDatabase(config.dbPath, config.geminiEmbedDim);
    const root = express();
    root.use('/api', createApiApp(config, db));
    const server = http.createServer(root);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    await closeServer();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects a renamed .exe across PDF, DOCX, TXT, and MD extensions', async () => {
    const cookie = await signupUser(baseUrl, 'u1@example.com');
    const exeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

    for (const ext of ['.pdf', '.docx', '.txt', '.md']) {
      const res = await uploadFile(
        baseUrl,
        cookie,
        `payload${ext}`,
        exeBytes,
        'application/octet-stream'
      );
      expect(res.status).toBe(400);
    }
  });

  it('rejects oversize files and PDFs exceeding max page limit synchronously before 202', async () => {
    const cookie = await signupUser(baseUrl, 'limits@example.com');

    const bigTxt = Buffer.alloc(1024 * 1024 + 512, 'a');
    const overSizeRes = await uploadFile(baseUrl, cookie, 'big.txt', bigTxt, 'text/plain');
    expect(overSizeRes.status).toBe(413);

    const threePagePdf = buildSimplePdf([
      [{ text: 'Page one text' }],
      [{ text: 'Page two text' }],
      [{ text: 'Page three text' }],
    ]);
    const overPageRes = await uploadFile(baseUrl, cookie, 'long.pdf', threePagePdf, 'application/pdf');
    expect(overPageRes.status).toBe(400);
    const body = (await overPageRes.json()) as { error: string };
    expect(body.error).toContain('page limit');
  });

  it('accepts valid PDF, DOCX, TXT, and MD files and stores them under data/files/<user_id>/', async () => {
    const cookie = await signupUser(baseUrl, 'valid@example.com');

    const pdf = buildSimplePdf([[{ text: 'Hello PDF world' }]]);
    const rPdf = await uploadFile(baseUrl, cookie, 'report.pdf', pdf, 'application/pdf');
    expect(rPdf.status).toBe(202);
    const pdfJson = (await rPdf.json()) as { document: { id: number; status: string; page_count: number } };
    expect(pdfJson.document.status).toBe('processing');
    expect(pdfJson.document.page_count).toBe(1);

    const docx = buildSimpleDocx([{ text: 'Section 1', heading: true }, { text: 'Body text.' }]);
    const rDocx = await uploadFile(
      baseUrl,
      cookie,
      'notes.docx',
      docx,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    expect(rDocx.status).toBe(202);

    const rMd = await uploadFile(baseUrl, cookie, 'readme.md', Buffer.from('# Title\n\nContent'), 'text/markdown');
    expect(rMd.status).toBe(202);

    // Check file stored under data/files/1/ with random filename
    const userDir = path.join(config.filesDir, '1');
    const files = fs.readdirSync(userDir);
    expect(files.length).toBe(3);
    expect(files.some((f) => f === 'report.pdf')).toBe(false);

    // Owner can stream PDF inline with nosniff, frame-ancestors, and private no-store cache header
    const fileRes = await fetch(`${baseUrl}/api/documents/${pdfJson.document.id}/file`, {
      headers: { Cookie: cookie },
    });
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get('cache-control')).toContain('no-store');
    expect(fileRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(fileRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(fileRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(fileRes.headers.get('content-disposition')).toContain('inline');
    expect(fileRes.headers.get('content-disposition')).toContain('filename="report.pdf"');
    const downloaded = Buffer.from(await fileRes.arrayBuffer());
    expect(downloaded.equals(pdf)).toBe(true);

    // Non-PDF forces attachment even without ?download=1
    const docsJson = (await (
      await fetch(`${baseUrl}/api/documents`, { headers: { Cookie: cookie } })
    ).json()) as { documents: Array<{ id: number; name: string }> };
    const mdDoc = docsJson.documents.find((d) => d.name === 'readme.md')!;
    const mdRes = await fetch(`${baseUrl}/api/documents/${mdDoc.id}/file`, {
      headers: { Cookie: cookie },
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(mdRes.headers.get('content-disposition')).toContain('attachment');
  });

  it('sanitizes filenames across POSIX/Windows separators and blocks path traversal in storage keys', () => {
    expect(sanitizeOriginalFilename('C:\\fakepath\\..\\..\\evil.pdf')).toBe('evil.pdf');
    expect(sanitizeOriginalFilename('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(sanitizeOriginalFilename('...hidden\r\n.md')).toBe('hidden.md');

    expect(resolveUserFilePath(config.filesDir, 1, '../2/secret.pdf')).toBeNull();
    expect(resolveUserFilePath(config.filesDir, 1, '..\\2\\secret.pdf')).toBeNull();
    expect(resolveUserFilePath(config.filesDir, 1, 'not-a-uuid.pdf')).toBeNull();
    expect(
      resolveUserFilePath(config.filesDir, 1, '123e4567-e89b-12d3-a456-426614174000.pdf')
    ).not.toBeNull();
  });

  it('detects duplicate hash (409), same name replacement, and allows a second user to upload the same file', async () => {
    const cookieA = await signupUser(baseUrl, 'a@example.com');
    const cookieB = await signupUser(baseUrl, 'b@example.com');

    const v1 = Buffer.from('Contract v1 terms');
    const v2 = Buffer.from('Contract v2 updated terms');

    const r1 = await uploadFile(baseUrl, cookieA, 'contract.txt', v1, 'text/plain');
    expect(r1.status).toBe(202);
    const d1 = ((await r1.json()) as { document: { id: number; family_id: string; version: number } }).document;

    // Duplicate hash for same user -> 409
    const dup = await uploadFile(baseUrl, cookieA, 'renamed-copy.txt', v1, 'text/plain');
    expect(dup.status).toBe(409);
    const dupJson = (await dup.json()) as { reason: string; document: { id: number } };
    expect(dupJson.reason).toBe('duplicate_hash');
    expect(dupJson.document.id).toBe(d1.id);

    // Same name, different hash -> 409 same_name prompt
    const sameName = await uploadFile(baseUrl, cookieA, 'contract.txt', v2, 'text/plain');
    expect(sameName.status).toBe(409);
    const sameNameJson = (await sameName.json()) as { reason: string };
    expect(sameNameJson.reason).toBe('same_name');

    // Replace route creates v2 in the same family
    const rep = await uploadFile(
      baseUrl,
      cookieA,
      'contract.txt',
      v2,
      'text/plain',
      `/api/documents/${d1.id}/replace`
    );
    expect(rep.status).toBe(202);
    const d2 = ((await rep.json()) as { document: { id: number; family_id: string; version: number } }).document;
    expect(d2.family_id).toBe(d1.family_id);
    expect(d2.version).toBe(2);

    // User B can upload exact same v1 file independently -> 202
    const rB = await uploadFile(baseUrl, cookieB, 'contract.txt', v1, 'text/plain');
    expect(rB.status).toBe(202);

    // User B cannot access User A's file -> 404 (not 403)
    const crossFile = await fetch(`${baseUrl}/api/documents/${d1.id}/file`, {
      headers: { Cookie: cookieB },
    });
    expect(crossFile.status).toBe(404);
  });
});
