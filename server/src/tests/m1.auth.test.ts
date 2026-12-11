import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../config.js';
import { openDatabase } from '../db/connection.js';
import { createApiApp } from '../app.js';
import { loginRateLimiter, signupRateLimiter } from '../auth/rateLimit.js';
import { hashSessionToken } from '../auth/crypto.js';

function makeTestConfig(tmpDir: string): AppConfig {
  return loadConfig({
    GEMINI_API_KEY: 'test-key-not-used-in-m1',
    DATA_DIR: tmpDir,
    NODE_ENV: 'test',
  });
}

async function startTestServer(config: AppConfig, db: Database.Database) {
  const root = express();
  root.use('/api', createApiApp(config, db));
  const server = http.createServer(root);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('M1: config, migrations, and auth', () => {
  let tmpDir: string;
  let db: Database.Database;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeEach(async () => {
    loginRateLimiter.reset();
    signupRateLimiter.reset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m1-'));
    const config = makeTestConfig(tmpDir);
    db = openDatabase(config.dbPath, config.geminiEmbedDim);
    const srv = await startTestServer(config, db);
    baseUrl = srv.baseUrl;
    closeServer = srv.close;
  });

  afterEach(async () => {
    await closeServer();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fails fast when GEMINI_API_KEY is missing', () => {
    expect(() => loadConfig({ GEMINI_API_KEY: '' })).toThrow('Invalid configuration');
  });

  it('recovers stuck processing documents as failed on startup', () => {
    const userRes = db
      .prepare(`INSERT INTO users (email, password_hash) VALUES ('a@b.com', 'x')`)
      .run();
    const userId = Number(userRes.lastInsertRowid);
    db.prepare(
      `INSERT INTO documents (user_id, family_id, name, version, status, sha256, mime, size_bytes, storage_key)
       VALUES (?, 'fam1', 'doc.pdf', 1, 'processing', 'abc', 'application/pdf', 100, 'k1')`
    ).run(userId);
    db.close();

    const config = makeTestConfig(tmpDir);
    db = openDatabase(config.dbPath, config.geminiEmbedDim);
    const row = db
      .prepare(`SELECT status, error FROM documents WHERE user_id = ?`)
      .get(userId) as { status: string; error: string };
    expect(row.status).toBe('failed');
    expect(row.error).toContain('restarted');
  });

  it('supports signup, /api/me, logout, login with hashed cookie sessions and generic errors', async () => {
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'Alice@Example.com', password: 'password123' }),
    });
    expect(signupRes.status).toBe(201);
    const setCookie = signupRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('rag_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookieHeader = setCookie.split(';')[0];
    const rawToken = decodeURIComponent(cookieHeader.split('=')[1]);
    // Verify token is stored hashed, not plaintext
    const sessionRow = db
      .prepare(`SELECT token_hash FROM sessions LIMIT 1`)
      .get() as { token_hash: string };
    expect(sessionRow.token_hash).toBe(hashSessionToken(rawToken));
    expect(sessionRow.token_hash).not.toBe(rawToken);

    const meRes = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookieHeader } });
    expect(meRes.status).toBe(200);
    const meData = (await meRes.json()) as { user: { email: string } };
    expect(meData.user.email).toBe('alice@example.com');

    // Duplicate email gives generic 400
    const dupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'password123' }),
    });
    expect(dupRes.status).toBe(400);
    const dupBody = (await dupRes.json()) as { error: string };
    expect(dupBody.error.toLowerCase()).not.toContain('already');

    // Wrong password and missing user give identical generic 401
    const badPwRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'wrongpassword' }),
    });
    const missingUserRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
    });
    expect(badPwRes.status).toBe(401);
    expect(missingUserRes.status).toBe(401);
    expect(await badPwRes.json()).toEqual(await missingUserRes.json());

    // Logout clears session
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    expect(logoutRes.status).toBe(200);

    const meAfterLogout = await fetch(`${baseUrl}/api/me`, {
      headers: { Cookie: cookieHeader },
    });
    expect(meAfterLogout.status).toBe(401);

    // Unauthenticated calls are rejected across all protected routes
    for (const [method, urlPath] of [
      ['GET', '/api/me'],
      ['DELETE', '/api/me'],
      ['GET', '/api/documents'],
      ['POST', '/api/documents'],
      ['GET', '/api/documents/1/file'],
      ['DELETE', '/api/documents/1'],
      ['GET', '/api/conversations'],
      ['POST', '/api/conversations'],
      ['GET', '/api/conversations/1'],
      ['POST', '/api/conversations/1/messages'],
    ] as const) {
      const unauth = await fetch(`${baseUrl}${urlPath}`, { method });
      expect(unauth.status).toBe(401);
    }

    // Login works
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
  });

  it('sets Secure flag on session cookies when NODE_ENV=production', async () => {
    const prodTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-m1-prod-'));
    const prodConfig = loadConfig({
      GEMINI_API_KEY: 'test-key',
      DATA_DIR: prodTmp,
      NODE_ENV: 'production',
    });
    const prodDb = openDatabase(prodConfig.dbPath, prodConfig.geminiEmbedDim);
    const prodSrv = await startTestServer(prodConfig, prodDb);
    try {
      const res = await fetch(`${prodSrv.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'prod@example.com', password: 'Password123!' }),
      });
      expect(res.status).toBe(201);
      const setCookie = res.headers.get('set-cookie') || '';
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Secure');
    } finally {
      await prodSrv.close();
      prodDb.close();
      fs.rmSync(prodTmp, { recursive: true, force: true });
    }
  });

  it('rejects cross-origin CSRF requests, expired sessions, and excessive login attempts', async () => {
    const csrfRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ email: 'a@b.com', password: 'password123' }),
    });
    expect(csrfRes.status).toBe(403);

    // Expired session rejected
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'exp@example.com', password: 'password123' }),
    });
    const cookieHeader = (signupRes.headers.get('set-cookie') || '').split(';')[0];
    db.prepare(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'`).run();
    const meExp = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookieHeader } });
    expect(meExp.status).toBe(401);

    // Rate limit on login
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'exp@example.com', password: 'wrongpassword' }),
      });
      expect(r.status).toBe(401);
    }
    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'exp@example.com', password: 'wrongpassword' }),
    });
    expect(limited.status).toBe(429);
  });
});
