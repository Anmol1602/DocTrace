import crypto from 'node:crypto';
import fs from 'node:fs';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import multer from 'multer';
import type { AppConfig } from '../config.js';
import { requireAuth } from '../auth/middleware.js';
import {
  sanitizeOriginalFilename,
  UploadValidationError,
  validateUploadedBuffer,
} from './validation.js';
import { deleteUserFile, resolveUserFilePath, writeUserFile } from './storage.js';

export interface DocumentRow {
  id: number;
  user_id: number;
  family_id: string;
  name: string;
  version: number;
  status: 'processing' | 'ready' | 'failed' | 'archived';
  sha256: string;
  mime: string;
  size_bytes: number;
  storage_key: string;
  page_count: number;
  unreadable_pages: string;
  summary: string | null;
  error: string | null;
  created_at: string;
}

export interface DocumentDto {
  id: number;
  family_id: string;
  name: string;
  version: number;
  status: 'processing' | 'ready' | 'failed' | 'archived';
  sha256: string;
  mime: string;
  size_bytes: number;
  page_count: number;
  unreadable_pages: number[];
  summary: string | null;
  error: string | null;
  created_at: string;
}

export function formatDocument(row: DocumentRow): DocumentDto {
  let unreadablePages: number[] = [];
  try {
    const parsed = JSON.parse(row.unreadable_pages);
    if (Array.isArray(parsed)) {
      unreadablePages = parsed.filter((n): n is number => typeof n === 'number');
    }
  } catch {
    unreadablePages = [];
  }

  return {
    id: row.id,
    family_id: row.family_id,
    name: row.name,
    version: row.version,
    status: row.status,
    sha256: row.sha256,
    mime: row.mime,
    size_bytes: row.size_bytes,
    page_count: row.page_count,
    unreadable_pages: unreadablePages,
    summary: row.summary,
    error: row.error,
    created_at: row.created_at,
  };
}

export type OnDocumentUploaded = (documentId: number, userId: number) => void;

const SERVE_CONTENT_TYPES: Record<string, string> = {
  'application/pdf': 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain': 'text/plain; charset=utf-8',
  'text/markdown': 'text/plain; charset=utf-8',
};

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function toSafeAsciiFilename(value: string): string {
  const ascii = value
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim();
  return ascii.slice(0, 120) || 'document';
}

export function createDocumentsRouter(
  db: Database.Database,
  config: AppConfig,
  onUploaded?: OnDocumentUploaded
): Router {
  const router = Router();
  const auth = requireAuth(db);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
    },
  });

  const handleSingleFileUpload = (req: Request, res: Response, next: NextFunction): void => {
    upload.single('file')(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const maxMb = Math.round((config.maxUploadBytes / (1024 * 1024)) * 10) / 10;
          res.status(413).json({ error: `File exceeds maximum upload size of ${maxMb} MB.` });
          return;
        }
        res.status(400).json({ error: 'Invalid multipart upload.' });
        return;
      }
      next(err);
    });
  };

  router.get('/', auth, (req, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare(
        `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                storage_key, page_count, unreadable_pages, summary, error, created_at
         FROM documents
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`
      )
      .all(userId) as DocumentRow[];

    res.json({ documents: rows.map(formatDocument) });
  });

  router.post('/', auth, handleSingleFileUpload, async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Missing file in upload.' });
        return;
      }

      const originalName = sanitizeOriginalFilename(file.originalname);
      const validated = await validateUploadedBuffer(
        file.buffer,
        originalName,
        config.maxPdfPages
      );

      const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

      const existingByHash = db
        .prepare(
          `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                  storage_key, page_count, unreadable_pages, summary, error, created_at
           FROM documents
           WHERE user_id = ? AND sha256 = ? AND status != 'failed'
           LIMIT 1`
        )
        .get(userId, sha256) as DocumentRow | undefined;

      if (existingByHash) {
        res.status(409).json({
          error: 'This exact file has already been uploaded.',
          reason: 'duplicate_hash',
          document: formatDocument(existingByHash),
        });
        return;
      }

      const forceNew = req.query.forceNew === 'true' || req.body?.forceNew === 'true';
      if (!forceNew) {
        const existingByName = db
          .prepare(
            `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                    storage_key, page_count, unreadable_pages, summary, error, created_at
             FROM documents
             WHERE user_id = ? AND name = ? AND status IN ('ready', 'processing')
             ORDER BY version DESC, id DESC
             LIMIT 1`
          )
          .get(userId, originalName) as DocumentRow | undefined;

        if (existingByName) {
          res.status(409).json({
            error: `A document named "${originalName}" already exists.`,
            reason: 'same_name',
            document: formatDocument(existingByName),
          });
          return;
        }
      }

      const storageKey = writeUserFile(config.filesDir, userId, validated.ext, file.buffer);
      const familyId = crypto.randomUUID();

      const insertRes = db
        .prepare(
          `INSERT INTO documents (
             user_id, family_id, name, version, status, sha256, mime, size_bytes, storage_key, page_count
           ) VALUES (?, ?, ?, 1, 'processing', ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          familyId,
          originalName,
          sha256,
          validated.mime,
          file.buffer.length,
          storageKey,
          validated.pageCount
        );

      const newId = Number(insertRes.lastInsertRowid);
      const inserted = db
        .prepare(
          `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                  storage_key, page_count, unreadable_pages, summary, error, created_at
           FROM documents
           WHERE id = ? AND user_id = ?`
        )
        .get(newId, userId) as DocumentRow;

      console.info(
        `[documents] upload doc_id=${newId} user_id=${userId} size=${file.buffer.length} pages=${validated.pageCount}`
      );
      onUploaded?.(newId, userId);
      res.status(202).json({ document: formatDocument(inserted) });
    } catch (err) {
      if (err instanceof UploadValidationError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  router.post('/:id/replace', auth, handleSingleFileUpload, async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const docId = parsePositiveIntId(req.params.id);
      if (docId === null) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      const target = db
        .prepare(
          `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                  storage_key, page_count, unreadable_pages, summary, error, created_at
           FROM documents
           WHERE id = ? AND user_id = ?`
        )
        .get(docId, userId) as DocumentRow | undefined;

      if (!target) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Missing file in upload.' });
        return;
      }

      const originalName = sanitizeOriginalFilename(file.originalname);
      const validated = await validateUploadedBuffer(
        file.buffer,
        originalName,
        config.maxPdfPages
      );

      const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
      const existingByHash = db
        .prepare(
          `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                  storage_key, page_count, unreadable_pages, summary, error, created_at
           FROM documents
           WHERE user_id = ? AND sha256 = ? AND status != 'failed'
           LIMIT 1`
        )
        .get(userId, sha256) as DocumentRow | undefined;

      if (existingByHash) {
        res.status(409).json({
          error: 'This exact file has already been uploaded.',
          reason: 'duplicate_hash',
          document: formatDocument(existingByHash),
        });
        return;
      }

      const storageKey = writeUserFile(config.filesDir, userId, validated.ext, file.buffer);

      const inserted = db.transaction(() => {
        const maxRow = db
          .prepare(
            `SELECT COALESCE(MAX(version), 0) AS max_ver
             FROM documents
             WHERE user_id = ? AND family_id = ?`
          )
          .get(userId, target.family_id) as { max_ver: number };
        const nextVersion = maxRow.max_ver + 1;

        const insertRes = db
          .prepare(
            `INSERT INTO documents (
               user_id, family_id, name, version, status, sha256, mime, size_bytes, storage_key, page_count
             ) VALUES (?, ?, ?, ?, 'processing', ?, ?, ?, ?, ?)`
          )
          .run(
            userId,
            target.family_id,
            originalName,
            nextVersion,
            sha256,
            validated.mime,
            file.buffer.length,
            storageKey,
            validated.pageCount
          );

        const newId = Number(insertRes.lastInsertRowid);
        return db
          .prepare(
            `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                    storage_key, page_count, unreadable_pages, summary, error, created_at
             FROM documents
             WHERE id = ? AND user_id = ?`
          )
          .get(newId, userId) as DocumentRow;
      })();

      console.info(
        `[documents] replace doc_id=${inserted.id} user_id=${userId} version=${inserted.version} size=${file.buffer.length}`
      );
      onUploaded?.(inserted.id, userId);
      res.status(202).json({ document: formatDocument(inserted) });
    } catch (err) {
      if (err instanceof UploadValidationError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  router.post('/:id/retry', auth, (req, res) => {
    const userId = req.user!.id;
    const docId = parsePositiveIntId(req.params.id);
    if (docId === null) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const doc = db
      .prepare(
        `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                storage_key, page_count, unreadable_pages, summary, error, created_at
         FROM documents
         WHERE id = ? AND user_id = ?`
      )
      .get(docId, userId) as DocumentRow | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (doc.status !== 'failed') {
      res.status(400).json({ error: 'Only failed documents can be retried.' });
      return;
    }

    const filePath = resolveUserFilePath(config.filesDir, userId, doc.storage_key);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Original file is missing from storage.' });
      return;
    }

    db.prepare(
      `UPDATE documents
       SET status = 'processing', error = NULL
       WHERE id = ? AND user_id = ? AND status = 'failed'`
    ).run(docId, userId);

    const updated = db
      .prepare(
        `SELECT id, user_id, family_id, name, version, status, sha256, mime, size_bytes,
                storage_key, page_count, unreadable_pages, summary, error, created_at
         FROM documents
         WHERE id = ? AND user_id = ?`
      )
      .get(docId, userId) as DocumentRow;

    console.info(`[documents] retry doc_id=${docId} user_id=${userId}`);
    onUploaded?.(docId, userId);
    res.status(202).json({ document: formatDocument(updated) });
  });

  router.get('/:id/file', auth, (req, res) => {
    const userId = req.user!.id;
    const docId = parsePositiveIntId(req.params.id);
    if (docId === null) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const doc = db
      .prepare(
        `SELECT id, user_id, name, mime, size_bytes, storage_key
         FROM documents
         WHERE id = ? AND user_id = ?`
      )
      .get(docId, userId) as
      | { id: number; user_id: number; name: string; mime: string; size_bytes: number; storage_key: string }
      | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const filePath = resolveUserFilePath(config.filesDir, userId, doc.storage_key);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    const safeMime = SERVE_CONTENT_TYPES[doc.mime];
    const contentType = safeMime ?? 'application/octet-stream';
    const forceAttachment = !safeMime || req.query.download === '1' || doc.mime !== 'application/pdf';
    const disposition = forceAttachment ? 'attachment' : 'inline';
    const fallbackName = toSafeAsciiFilename(doc.name);
    const encodedName = encodeRfc5987(doc.name);

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(doc.size_bytes));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`
    );

    fs.createReadStream(filePath).pipe(res);
  });

  router.delete('/:id', auth, (req, res) => {
    const userId = req.user!.id;
    const docId = parsePositiveIntId(req.params.id);
    if (docId === null) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const target = db
      .prepare(
        `SELECT id, family_id, storage_key
         FROM documents
         WHERE id = ? AND user_id = ?`
      )
      .get(docId, userId) as { id: number; family_id: string; storage_key: string } | undefined;

    if (!target) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const deleteFamily = req.query.family === 'true';

    const filesToDelete = db.transaction(() => {
      const docsToRemove = deleteFamily
        ? (db
            .prepare(
              `SELECT id, storage_key
               FROM documents
               WHERE user_id = ? AND family_id = ?`
            )
            .all(userId, target.family_id) as Array<{ id: number; storage_key: string }>)
        : [{ id: target.id, storage_key: target.storage_key }];

      const deletedIds = docsToRemove.map((d) => d.id);
      const deletedIdSet = new Set(deletedIds);

      const deleteVecByDoc = db.prepare(
        `DELETE FROM chunk_vec WHERE user_id = ? AND document_id = ?`
      );
      const selectChunkIds = db.prepare(
        `SELECT id FROM chunks WHERE user_id = ? AND document_id = ?`
      );
      const deleteFtsByChunk = db.prepare(
        `DELETE FROM chunks_fts WHERE user_id = ? AND chunk_id = ?`
      );
      const deleteChunksByDoc = db.prepare(
        `DELETE FROM chunks WHERE user_id = ? AND document_id = ?`
      );
      const deleteDocById = db.prepare(
        `DELETE FROM documents WHERE id = ? AND user_id = ?`
      );

      for (const removeId of deletedIds) {
        const chunkRows = selectChunkIds.all(userId, removeId) as Array<{ id: number }>;
        for (const cr of chunkRows) {
          deleteFtsByChunk.run(userId, cr.id);
        }
        deleteVecByDoc.run(BigInt(userId), BigInt(removeId));
        deleteChunksByDoc.run(userId, removeId);
        deleteDocById.run(removeId, userId);
      }

      // Redact stored quote text and mark citations as deleted in user's messages
      const msgs = db
        .prepare(
          `SELECT id, citations
           FROM messages
           WHERE user_id = ? AND citations != '[]'`
        )
        .all(userId) as Array<{ id: number; citations: string }>;

      const updateMsgCitations = db.prepare(
        `UPDATE messages SET citations = ? WHERE id = ? AND user_id = ?`
      );

      for (const msg of msgs) {
        try {
          const parsed = JSON.parse(msg.citations);
          if (!Array.isArray(parsed)) continue;
          let changed = false;
          const updated = parsed.map((cit: Record<string, unknown>) => {
            if (typeof cit?.document_id === 'number' && deletedIdSet.has(cit.document_id)) {
              changed = true;
              return {
                ...cit,
                deleted: true,
                quote: '',
              };
            }
            return cit;
          });
          if (changed) {
            updateMsgCitations.run(JSON.stringify(updated), msg.id, userId);
          }
        } catch {
          // ignore malformed citation JSON
        }
      }

      // Prune deleted document ids from any scoped conversations
      const scopedConvs = db
        .prepare(
          `SELECT id, scope
           FROM conversations
           WHERE user_id = ? AND scope != 'all'`
        )
        .all(userId) as Array<{ id: number; scope: string }>;
      const updateConvScope = db.prepare(
        `UPDATE conversations SET scope = ? WHERE id = ? AND user_id = ?`
      );

      for (const conv of scopedConvs) {
        try {
          const parsed = JSON.parse(conv.scope);
          if (!Array.isArray(parsed)) continue;
          const filtered = parsed.filter(
            (id): id is number => typeof id === 'number' && !deletedIdSet.has(id)
          );
          if (filtered.length !== parsed.length) {
            updateConvScope.run(JSON.stringify(filtered), conv.id, userId);
          }
        } catch {
          // ignore malformed scope
        }
      }

      return docsToRemove.map((d) => d.storage_key);
    })();

    for (const storageKey of filesToDelete) {
      deleteUserFile(config.filesDir, userId, storageKey);
    }

    console.info(
      `[documents] delete doc_id=${docId} user_id=${userId} family=${deleteFamily} count=${filesToDelete.length}`
    );
    res.json({ ok: true });
  });

  return router;
}
