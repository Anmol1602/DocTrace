import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import type Database from 'better-sqlite3';
import type { AppConfig } from './config.js';
import { csrfProtection } from './auth/middleware.js';
import { createAuthRouter, createMeRouter } from './auth/routes.js';
import { createDocumentsRouter, type OnDocumentUploaded } from './documents/routes.js';
import { createChatRouter } from './chat/routes.js';
import { createGeminiClient, type LlmClient } from './llm/gemini.js';

export interface ApiAppOptions {
  onDocumentUploaded?: OnDocumentUploaded;
  llm?: LlmClient;
}

export function createApiApp(
  config: AppConfig,
  db: Database.Database,
  options?: ApiAppOptions
): Express {
  const app = express();
  app.disable('x-powered-by');
  const llm = options?.llm ?? createGeminiClient(config);

  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));
  app.use(csrfProtection);

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use('/auth', createAuthRouter(db, config.isProd));
  app.use('/documents', createDocumentsRouter(db, config, options?.onDocumentUploaded));
  app.use('/conversations', createChatRouter(db, config, llm));
  app.use('/', createMeRouter(db, config.isProd, config.filesDir));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = status >= 500 ? 'Internal server error' : (err as { message?: string }).message || 'Request error';
    if (status >= 500) {
      console.error(`[api] error status=${status}`);
    }
    res.status(status).json({ error: message });
  });

  return app;
}
