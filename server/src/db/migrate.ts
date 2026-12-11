import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function runMigrations(db: Database.Database, embedDim: number): void {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schemaSql);

  const existingDimRow = db
    .prepare(`SELECT value FROM schema_meta WHERE key = 'embed_dim'`)
    .get() as { value: string } | undefined;

  if (!existingDimRow) {
    db.prepare(`INSERT INTO schema_meta (key, value) VALUES ('embed_dim', ?)`).run(
      String(embedDim)
    );
  } else if (Number(existingDimRow.value) !== embedDim) {
    throw new Error(
      `Embedding dimension mismatch: database uses ${existingDimRow.value}, config specifies ${embedDim}. Re-index or reset data/.`
    );
  }

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vec USING vec0(
      chunk_id INTEGER PRIMARY KEY,
      embedding FLOAT[${embedDim}] distance_metric=cosine,
      user_id INTEGER,
      document_id INTEGER,
      is_active INTEGER
    );
  `);

  const msgCols = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === 'reduced_checking')) {
    db.exec(`ALTER TABLE messages ADD COLUMN reduced_checking INTEGER NOT NULL DEFAULT 0;`);
  }
}

export function recoverStuckProcessingJobs(db: Database.Database): number {
  const result = db
    .prepare(
      `UPDATE documents SET status = 'failed', error = 'Server restarted during processing' WHERE status = 'processing'`
    )
    .run();
  return result.changes;
}
