import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { recoverStuckProcessingJobs, runMigrations } from './migrate.js';

export function openDatabase(dbPath: string, embedDim: number): Database.Database {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  if (dbPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  sqliteVec.load(db);
  runMigrations(db, embedDim);

  const recovered = recoverStuckProcessingJobs(db);
  if (recovered > 0) {
    console.info(`[startup] recovered ${recovered} stuck processing document(s) as failed`);
  }

  return db;
}
