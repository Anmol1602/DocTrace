import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { requireAuth } from '../auth/middleware.js';
import type { LlmClient } from '../llm/gemini.js';
import { answerQuestion } from '../answer/pipeline.js';
import type { VerifiedCitation } from '../answer/types.js';
import type { ChatHistoryTurn, ConversationScope } from '../retrieval/types.js';

interface ConversationRow {
  id: number;
  user_id: number;
  title: string;
  scope: string;
  created_at: string;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  user_id: number;
  role: 'user' | 'assistant';
  content: string;
  citations: string;
  refused: number;
  reduced_checking: number;
  created_at: string;
}

const CreateConversationSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  scope: z.union([z.literal('all'), z.array(z.number().int().positive()).max(100)]).optional(),
});

const AskMessageSchema = z.object({
  content: z.string().trim().min(1).max(4000),
});

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseScope(raw: string): ConversationScope {
  if (raw === 'all') return 'all';
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((n): n is number => Number.isInteger(n) && n > 0);
    }
  } catch {
    // ignore malformed scope
  }
  return 'all';
}

function formatConversation(row: ConversationRow) {
  return {
    id: row.id,
    title: row.title,
    scope: parseScope(row.scope),
    created_at: row.created_at,
  };
}

function formatMessage(row: MessageRow) {
  let citations: VerifiedCitation[] = [];
  try {
    const parsed = JSON.parse(row.citations);
    if (Array.isArray(parsed)) {
      citations = parsed as VerifiedCitation[];
    }
  } catch {
    citations = [];
  }

  return {
    id: row.id,
    conversation_id: row.conversation_id,
    role: row.role,
    content: row.content,
    citations,
    refused: Boolean(row.refused),
    reduced_checking: Boolean(row.reduced_checking),
    created_at: row.created_at,
  };
}

export function createChatRouter(
  db: Database.Database,
  config: AppConfig,
  llm: LlmClient
): Router {
  const router = Router();
  const auth = requireAuth(db);

  router.get('/', auth, (req, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare(
        `SELECT id, user_id, title, scope, created_at
         FROM conversations
         WHERE user_id = ?
         ORDER BY id DESC`
      )
      .all(userId) as ConversationRow[];

    res.json({ conversations: rows.map(formatConversation) });
  });

  router.post('/', auth, (req, res) => {
    const userId = req.user!.id;
    const parsed = CreateConversationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid conversation request.' });
      return;
    }

    const title = parsed.data.title ?? 'New chat';
    const rawScope = parsed.data.scope ?? 'all';
    let scopeStr = 'all';

    if (Array.isArray(rawScope)) {
      const uniqueIds = [...new Set(rawScope)];
      if (uniqueIds.length > 0) {
        const placeholders = uniqueIds.map(() => '?').join(', ');
        const owned = db
          .prepare(
            `SELECT id FROM documents WHERE user_id = ? AND id IN (${placeholders})`
          )
          .all(userId, ...uniqueIds) as Array<{ id: number }>;
        if (owned.length !== uniqueIds.length) {
          res.status(404).json({ error: 'Document not found' });
          return;
        }
      }
      scopeStr = JSON.stringify(uniqueIds);
    }

    const insertRes = db
      .prepare(`INSERT INTO conversations (user_id, title, scope) VALUES (?, ?, ?)`)
      .run(userId, title, scopeStr);
    const convId = Number(insertRes.lastInsertRowid);
    const row = db
      .prepare(
        `SELECT id, user_id, title, scope, created_at
         FROM conversations
         WHERE id = ? AND user_id = ?`
      )
      .get(convId, userId) as ConversationRow;

    res.status(201).json({ conversation: formatConversation(row) });
  });

  router.get('/:id', auth, (req, res) => {
    const userId = req.user!.id;
    const convId = parsePositiveIntId(req.params.id);
    if (convId === null) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const conv = db
      .prepare(
        `SELECT id, user_id, title, scope, created_at
         FROM conversations
         WHERE id = ? AND user_id = ?`
      )
      .get(convId, userId) as ConversationRow | undefined;

    if (!conv) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const msgs = db
      .prepare(
        `SELECT id, conversation_id, user_id, role, content, citations, refused, reduced_checking, created_at
         FROM messages
         WHERE conversation_id = ? AND user_id = ?
         ORDER BY id ASC`
      )
      .all(convId, userId) as MessageRow[];

    res.json({
      conversation: formatConversation(conv),
      messages: msgs.map(formatMessage),
    });
  });

  router.delete('/:id', auth, (req, res) => {
    const userId = req.user!.id;
    const convId = parsePositiveIntId(req.params.id);
    if (convId === null) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const del = db
      .prepare(`DELETE FROM conversations WHERE id = ? AND user_id = ?`)
      .run(convId, userId);

    if (del.changes === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/:id/messages', auth, async (req, res) => {
    const started = Date.now();
    const userId = req.user!.id;
    const convId = parsePositiveIntId(req.params.id);
    if (convId === null) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const conv = db
      .prepare(
        `SELECT id, user_id, title, scope, created_at
         FROM conversations
         WHERE id = ? AND user_id = ?`
      )
      .get(convId, userId) as ConversationRow | undefined;

    if (!conv) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const parsed = AskMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a non-empty question.' });
      return;
    }

    const question = parsed.data.content;
    const historyRows = db
      .prepare(
        `SELECT role, content
         FROM messages
         WHERE conversation_id = ? AND user_id = ?
         ORDER BY id DESC
         LIMIT 6`
      )
      .all(convId, userId) as Array<{ role: 'user' | 'assistant'; content: string }>;
    const recentHistory: ChatHistoryTurn[] = historyRows.reverse();

    const userMsgRes = db
      .prepare(
        `INSERT INTO messages (conversation_id, user_id, role, content, citations, refused)
         VALUES (?, ?, 'user', ?, '[]', 0)`
      )
      .run(convId, userId, question);
    const userMsgId = Number(userMsgRes.lastInsertRowid);

    if (conv.title === 'New chat') {
      // Shorten long questions at a word boundary and mark the cut with "..."
      const flat = question.replace(/\s+/g, ' ').trim();
      const autoTitle =
        flat.length > 60 ? `${flat.slice(0, 57).replace(/\s+\S*$/, '')}...` : flat;
      db.prepare(`UPDATE conversations SET title = ? WHERE id = ? AND user_id = ?`).run(
        autoTitle,
        convId,
        userId
      );
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
      }
    });

    const sendEvent = (event: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const userMessageRow = db
        .prepare(
          `SELECT id, conversation_id, user_id, role, content, citations, refused, reduced_checking, created_at
           FROM messages
           WHERE id = ? AND user_id = ?`
        )
        .get(userMsgId, userId) as MessageRow;
      sendEvent('user_message', { message: formatMessage(userMessageRow) });

      const result = await answerQuestion(db, llm, config, {
        userId,
        question,
        recentHistory,
        scope: parseScope(conv.scope),
        onProgress: (step, label) => {
          sendEvent('progress', { step, label });
        },
      });

      const assistantRes = db
        .prepare(
          `INSERT INTO messages (conversation_id, user_id, role, content, citations, refused, reduced_checking)
           VALUES (?, ?, 'assistant', ?, ?, ?, ?)`
        )
        .run(
          convId,
          userId,
          result.content,
          JSON.stringify(result.citations),
          result.refused ? 1 : 0,
          result.reducedChecking ? 1 : 0
        );

      const assistantId = Number(assistantRes.lastInsertRowid);
      const assistantRow = db
        .prepare(
          `SELECT id, conversation_id, user_id, role, content, citations, refused, reduced_checking, created_at
           FROM messages
           WHERE id = ? AND user_id = ?`
        )
        .get(assistantId, userId) as MessageRow;

      console.info(
        `[chat] answer conv_id=${convId} user_id=${userId} msg_id=${assistantId} refused=${result.refused} citations=${result.citations.length} ms=${Date.now() - started}`
      );

      sendEvent('message', { message: formatMessage(assistantRow) });
      sendEvent('done', { ok: true });
    } catch {
      console.error(`[chat] error conv_id=${convId} user_id=${userId} ms=${Date.now() - started}`);
      sendEvent('error', { error: 'Failed to generate a verified answer.' });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
