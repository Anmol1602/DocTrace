import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { generateSessionToken, hashPassword, hashSessionToken, verifyPassword } from './crypto.js';
import { requireAuth, SESSION_COOKIE_NAME } from './middleware.js';
import { loginRateLimiter, rateLimitMiddleware, signupRateLimiter } from './rateLimit.js';
import { deleteAllUserFiles } from '../documents/storage.js';

const AuthBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
});

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function createSession(db: Database.Database, userId: number, ttlMs = SESSION_TTL_MS): string {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)`).run(
    userId,
    tokenHash,
    expiresAt
  );
  return token;
}

function setSessionCookie(
  res: import('express').Response,
  token: string,
  isProd: boolean
): void {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

export function createAuthRouter(db: Database.Database, isProd: boolean): Router {
  const router = Router();

  router.post(
    '/signup',
    rateLimitMiddleware(signupRateLimiter, 'signup'),
    async (req, res, next) => {
      try {
        const parsed = AuthBodySchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Please provide a valid email and a password of at least 8 characters.' });
          return;
        }

        const email = parsed.data.email.toLowerCase();
        const passwordHash = await hashPassword(parsed.data.password);

        let userId: number;
        try {
          const result = db
            .prepare(`INSERT INTO users (email, password_hash) VALUES (?, ?)`)
            .run(email, passwordHash);
          userId = Number(result.lastInsertRowid);
        } catch (err: unknown) {
          const sqliteErr = err as { code?: string };
          if (sqliteErr.code === 'SQLITE_CONSTRAINT_UNIQUE') {
            // Generic error so signup does not enumerate existing accounts
            res.status(400).json({ error: 'Could not create account with those details.' });
            return;
          }
          throw err;
        }

        const token = createSession(db, userId);
        setSessionCookie(res, token, isProd);
        console.info(`[auth] signup user_id=${userId}`);
        res.status(201).json({ user: { id: userId, email } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/login',
    rateLimitMiddleware(loginRateLimiter, 'login'),
    async (req, res, next) => {
      try {
        const parsed = AuthBodySchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(401).json({ error: 'Invalid email or password.' });
          return;
        }

        const email = parsed.data.email.toLowerCase();
        const row = db
          .prepare(`SELECT id, email, password_hash FROM users WHERE email = ?`)
          .get(email) as { id: number; email: string; password_hash: string } | undefined;

        if (!row) {
          // Run a dummy verify to keep timing closer across missing vs wrong password
          await verifyPassword('$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', parsed.data.password);
          res.status(401).json({ error: 'Invalid email or password.' });
          return;
        }

        const ok = await verifyPassword(row.password_hash, parsed.data.password);
        if (!ok) {
          res.status(401).json({ error: 'Invalid email or password.' });
          return;
        }

        const token = createSession(db, row.id);
        setSessionCookie(res, token, isProd);
        console.info(`[auth] login user_id=${row.id}`);
        res.json({ user: { id: row.id, email: row.email } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post('/logout', requireAuth(db), (req, res) => {
    if (req.sessionId !== undefined) {
      db.prepare(`DELETE FROM sessions WHERE id = ? AND user_id = ?`).run(
        req.sessionId,
        req.user!.id
      );
    }
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
    });
    res.json({ ok: true });
  });

  return router;
}

export function createMeRouter(db: Database.Database, isProd: boolean, filesDir?: string): Router {
  const router = Router();
  const auth = requireAuth(db);

  router.get('/me', auth, (req, res) => {
    res.json({ user: req.user });
  });

  router.delete('/me', auth, (req, res) => {
    const userId = req.user!.id;
    db.transaction(() => {
      db.prepare(`DELETE FROM chunk_vec WHERE user_id = ?`).run(BigInt(userId));
      db.prepare(`DELETE FROM chunks_fts WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM messages WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM conversations WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM documents WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
    })();
    if (filesDir) {
      deleteAllUserFiles(filesDir, userId);
    }
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
    });
    console.info(`[auth] account_deleted user_id=${userId}`);
    res.json({ ok: true });
  });

  return router;
}
