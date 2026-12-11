import type { Request, Response, NextFunction } from 'express';
import type Database from 'better-sqlite3';
import { hashSessionToken } from './crypto.js';

export const SESSION_COOKIE_NAME = 'rag_session';

export interface AuthenticatedUser {
  id: number;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      sessionId?: number;
    }
  }
}

function extractOrigin(urlStr: string): string | null {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }

  const secFetchSite = req.get('sec-fetch-site');
  if (secFetchSite === 'cross-site') {
    res.status(403).json({ error: 'CSRF check failed' });
    return;
  }

  const host = req.get('host');
  const originHeader = req.get('origin');
  const refererHeader = req.get('referer');

  if (originHeader) {
    if (!host) {
      res.status(403).json({ error: 'CSRF check failed' });
      return;
    }
    const parsedOrigin = extractOrigin(originHeader);
    const expectedHttp = `http://${host}`;
    const expectedHttps = `https://${host}`;
    if (parsedOrigin !== expectedHttp && parsedOrigin !== expectedHttps) {
      res.status(403).json({ error: 'CSRF check failed' });
      return;
    }
  } else if (refererHeader) {
    if (!host) {
      res.status(403).json({ error: 'CSRF check failed' });
      return;
    }
    const parsedReferer = extractOrigin(refererHeader);
    const expectedHttp = `http://${host}`;
    const expectedHttps = `https://${host}`;
    if (parsedReferer !== expectedHttp && parsedReferer !== expectedHttps) {
      res.status(403).json({ error: 'CSRF check failed' });
      return;
    }
  }

  next();
}

export function requireAuth(db: Database.Database) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (typeof rawToken !== 'string' || rawToken.length < 16) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const tokenHash = hashSessionToken(rawToken);
    const row = db
      .prepare(
        `SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.email
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`
      )
      .get(tokenHash) as
      | { session_id: number; expires_at: string; user_id: number; email: string }
      | undefined;

    if (!row) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.session_id);
      res.status(401).json({ error: 'Session expired' });
      return;
    }

    req.user = { id: row.user_id, email: row.email };
    req.sessionId = row.session_id;
    next();
  };
}
