if (process.argv.includes('--prod') && !process.env.NODE_ENV) {
  Reflect.set(process.env, 'NODE_ENV', 'production');
}

import express from 'express';
import nextModule from 'next';
import { loadConfig } from './config.js';
import { openDatabase } from './db/connection.js';
import { createApiApp } from './app.js';
import { createGeminiClient, validateGenModelOnStartup } from './llm/gemini.js';
import { IngestionWorker } from './ingest/worker.js';

type CreateNextServer = typeof nextModule.default;
const createNextServer: CreateNextServer =
  (nextModule as unknown as { default?: CreateNextServer }).default ??
  (nextModule as unknown as CreateNextServer);

async function main(): Promise<void> {
  const config = loadConfig();
  await validateGenModelOnStartup(config);
  const db = openDatabase(config.dbPath, config.geminiEmbedDim);
  const llm = createGeminiClient(config);
  const worker = new IngestionWorker(db, config, llm);
  const apiApp = createApiApp(config, db, {
    onDocumentUploaded: (docId, userId) => worker.enqueue(docId, userId),
    llm,
  });

  const nextApp = createNextServer({
    dev: !config.isProd,
    dir: config.webDir,
  });
  const nextHandler = nextApp.getRequestHandler();

  await nextApp.prepare();

  const rootApp = express();
  rootApp.disable('x-powered-by');
  rootApp.use('/api', apiApp);
  rootApp.all('*', (req, res) => {
    return nextHandler(req, res);
  });

  const server = rootApp.listen(config.port, () => {
    console.info(`Server listening on http://localhost:${config.port}`);
  });

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[startup] failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
