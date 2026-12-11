import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { AppConfig } from '../config.js';
import { resolveUserFilePath } from '../documents/storage.js';
import { extractAndChunkDocument } from './extract.js';
import { serializeVector, summarizeDocumentExcerpt, type LlmClient } from '../llm/gemini.js';

interface QueueJob {
  docId: number;
  userId: number;
}

export interface WorkerHooks {
  onBeforeCommit?: (docId: number, userId: number) => Promise<void> | void;
}

function formatUserSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const lower = raw.toLowerCase();
  if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return 'Gemini API rate limit exceeded while indexing. Please wait a minute and retry.';
  }
  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('timeout')) {
    return 'Gemini API was temporarily unavailable while indexing. Please retry.';
  }
  return raw.slice(0, 200) || 'Document indexing failed.';
}

export class IngestionWorker {
  private queue: QueueJob[] = [];
  private processing = false;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly db: Database.Database,
    private readonly config: AppConfig,
    private readonly llm: LlmClient,
    private readonly hooks?: WorkerHooks
  ) {}

  enqueue(docId: number, userId: number): void {
    this.queue.push({ docId, userId });
    if (!this.processing) {
      void this.drain();
    }
  }

  waitForIdle(): Promise<void> {
    if (!this.processing && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveIdleWaiters(): void {
    if (this.processing || this.queue.length > 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private async drain(): Promise<void> {
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        await this.processOne(job.docId, job.userId);
      }
    } finally {
      this.processing = false;
      this.resolveIdleWaiters();
    }
  }

  private async processOne(docId: number, userId: number): Promise<void> {
    const started = Date.now();
    try {
      const doc = this.db
        .prepare(
          `SELECT id, user_id, family_id, name, version, status, mime, storage_key
           FROM documents
           WHERE id = ? AND user_id = ?`
        )
        .get(docId, userId) as
        | {
            id: number;
            user_id: number;
            family_id: string;
            name: string;
            version: number;
            status: string;
            mime: string;
            storage_key: string;
          }
        | undefined;

      if (!doc || doc.status !== 'processing') {
        return;
      }

      const filePath = resolveUserFilePath(this.config.filesDir, userId, doc.storage_key);
      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error('Stored file missing from disk.');
      }

      const buffer = fs.readFileSync(filePath);
      const extracted = await extractAndChunkDocument(buffer, doc.mime);

      const prefixedTexts = extracted.chunks.map((c) => {
        const section = c.heading ? `Section: ${c.heading}\n` : '';
        return `Document: ${doc.name}\n${section}\n${c.text}`;
      });

      const embeddings =
        prefixedTexts.length > 0
          ? await this.llm.embedTexts(prefixedTexts, 'RETRIEVAL_DOCUMENT')
          : [];

      const summary = await summarizeDocumentExcerpt(
        this.llm,
        doc.name,
        extracted.chunks.map((c) => c.text)
      );

      if (this.hooks?.onBeforeCommit) {
        await this.hooks.onBeforeCommit(docId, userId);
      }

      const committed = this.db.transaction(() => {
        const current = this.db
          .prepare(`SELECT id, family_id, status FROM documents WHERE id = ? AND user_id = ?`)
          .get(docId, userId) as { id: number; family_id: string; status: string } | undefined;

        if (!current || current.status !== 'processing') {
          return false;
        }

        const insertChunk = this.db.prepare(
          `INSERT INTO chunks (user_id, document_id, ordinal, page_start, page_end, heading, kind, text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const insertFts = this.db.prepare(
          `INSERT INTO chunks_fts (text, heading, chunk_id, user_id) VALUES (?, ?, ?, ?)`
        );
        const insertVec = this.db.prepare(
          `INSERT INTO chunk_vec (chunk_id, embedding, user_id, document_id, is_active)
           VALUES (?, ?, ?, ?, ?)`
        );

        for (let i = 0; i < extracted.chunks.length; i++) {
          const c = extracted.chunks[i];
          const vecBuf = serializeVector(embeddings[i]);
          const res = insertChunk.run(
            userId,
            docId,
            c.ordinal,
            c.pageStart,
            c.pageEnd,
            c.heading,
            c.kind,
            c.text
          );
          const chunkId = Number(res.lastInsertRowid);
          insertFts.run(c.text, c.heading, chunkId, userId);
          insertVec.run(BigInt(chunkId), vecBuf, BigInt(userId), BigInt(docId), 1n);
        }

        const prevReady = this.db
          .prepare(
            `SELECT id FROM documents
             WHERE user_id = ? AND family_id = ? AND id != ? AND status = 'ready'`
          )
          .all(userId, current.family_id, docId) as Array<{ id: number }>;

        if (prevReady.length > 0) {
          this.db
            .prepare(
              `UPDATE documents
               SET status = 'archived'
               WHERE user_id = ? AND family_id = ? AND id != ? AND status = 'ready'`
            )
            .run(userId, current.family_id, docId);

          const deactivateVec = this.db.prepare(
            `UPDATE chunk_vec SET is_active = 0 WHERE user_id = ? AND document_id = ?`
          );
          for (const oldDoc of prevReady) {
            deactivateVec.run(BigInt(userId), BigInt(oldDoc.id));
          }
        }

        this.db
          .prepare(
            `UPDATE documents
             SET status = 'ready', page_count = ?, unreadable_pages = ?, summary = ?, error = NULL
             WHERE id = ? AND user_id = ?`
          )
          .run(
            extracted.pageCount,
            JSON.stringify(extracted.unreadablePages),
            summary,
            docId,
            userId
          );

        return true;
      })();

      if (committed) {
        console.info(
          `[ingest] ready doc_id=${docId} user_id=${userId} chunks=${extracted.chunks.length} unreadable=${extracted.unreadablePages.length} ms=${Date.now() - started}`
        );
      }
    } catch (err) {
      const safeError = formatUserSafeError(err);
      this.db
        .prepare(
          `UPDATE documents
           SET status = 'failed', error = ?
           WHERE id = ? AND user_id = ? AND status = 'processing'`
        )
        .run(safeError, docId, userId);
      console.error(`[ingest] failed doc_id=${docId} user_id=${userId} ms=${Date.now() - started}`);
    }
  }
}
