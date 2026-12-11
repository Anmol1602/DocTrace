# RAG Document Chat App: v1 Feature Plan

How each early-user complaint maps to a feature, what is deliberately left out of v1, and how the app starts with a single command.

## 1. "A wrong answer is worse than no answer, and show me where it came from"

- Every answer carries citations: document name, version, page number and the exact passage. Clicking one opens the PDF at that page.
- The model may only answer from retrieved passages. If retrieval is weak, the app says "I couldn't find this in your documents" instead of guessing.
- After generation, a check confirms every citation points to a passage that was actually retrieved.
- Hybrid retrieval (keyword plus embeddings) with reranking, since contracts and manuals are full of exact terms and numbers that pure embeddings miss.

## 2. "My documents are private"

- Email/password signup with hashed passwords and httpOnly cookie sessions.
- The user ID is enforced inside every query, including the vector and keyword search, not filtered afterwards.
- Files are only served through authenticated endpoints, and no cache is shared across users.
- A test that proves user B can never retrieve user A's content.
- Logs never contain document text.
- We tell users plainly that passages are sent to the LLM provider.

## 3. "I upload newer versions"

- Uploading a file with the same name or a matching hash prompts "Is this a new version of X?"
- Only the latest version is searchable. The new version goes live only after it is fully indexed, so there is no half-old, half-new state.
- Old versions are either replaced or kept as archived and excluded from answers.

## 4. "Long PDFs full of tables"

- Page-aware extraction that detects tables and keeps each as a unit, with the header repeated when a large table is split.
- Chunks carry their section heading and page number.
- Scanned or unreadable pages are detected and reported to the user ("pages 14-20 had no readable text") instead of silently dropped.

## 5. "I don't always know what's in them"

- Document text is treated as untrusted data, so instructions hidden inside a file can't steer the model.
- Answers render as plain safe text, with no images or auto-links that could leak data.
- Upload validation covers file type, size and page limit.
- A short auto-summary on upload tells the user what's inside.
- If two documents contradict each other, the answer shows both with sources.

## 6. "When I delete, it's gone"

- Hard delete removes the file, chunks, embeddings, keyword index entries and any derived summaries.
- Chat citations to that document show "source deleted".
- Account deletion wipes everything.

## Chat basics

Streaming answers, conversation history, follow-up questions that work, and an option to search all documents or only selected ones.

## Deliberately left out of v1

- Team sharing and OAuth, since each add a lot of privacy surface.
- File types beyond PDF, DOCX and TXT/MD.
- Agents and tool use, which add risk and don't help accuracy.
- Billing and multi-language support.

## Evaluation set

A small set of questions with known answers, including unanswerable ones. It's the only real proof that "no answer beats a wrong answer".

## Single-command start

SQLite with FTS5 and sqlite-vec for users, documents, chunks, keyword search and vectors, so there are no external services. Then `npm install && npm start` runs Next.js and Express together, with only an API key in `.env` (an `.env.example` is committed, secrets never are). Docker is the alternative, but it adds friction for whoever tests it.

## Provider and decisions

Gemini handles both generation and embeddings, so a single `GEMINI_API_KEY` in `.env` is the only configuration. Model names and embedding dimensions are confirmed before the vector table schema is fixed.

- **Verified answers.** An answer is shown only after the server checks every citation and the support for each statement. The UI streams progress steps ("searching", "checking sources") instead of raw tokens.
- **Old versions are kept.** A replaced version is archived, visible to its owner and never searched. A delete button removes it for good.
- **PDF tables.** Clean tables are extracted and kept as units. Messy tables (merged cells, scanned layouts) are a documented limitation in the README.

## Architecture

### Layout and startup

- One repo with npm workspaces: `web/` (Next.js and Tailwind) and `server/` (Express), both TypeScript.
- Root `npm start` builds and runs both. Next proxies `/api/*` to Express, so cookies stay same-origin with no CORS setup.
- SQLite and uploaded files live in a gitignored `data/` folder. `.env.example` is committed, real secrets never are.

### Data model (SQLite with FTS5 and sqlite-vec)

| Table | Holds |
| --- | --- |
| users, sessions | Hashed passwords; session tokens stored hashed |
| documents | user\_id, name, version, status (processing, ready, failed, archived), content hash, page count, unreadable pages, summary |
| chunks | user\_id, document\_id, page range, section heading, kind (text or table), text |
| chunks\_fts, chunk\_vec | Keyword and vector indexes over chunks, both carrying user\_id |
| conversations, messages | Each answer stores its citations as chunk ids plus the quoted passage |

### Ingestion

1. Validate magic bytes (not just the extension), size and page count.
2. Extract per page with text positions so tables can be detected. Pages with almost no text are flagged as unreadable.
3. Chunk by heading. A table stays one chunk; a table too big for one chunk is split with its header row repeated.
4. Embed in batches, then write all chunks in a single transaction.
5. Mark the document ready and archive the previous version in the same transaction. A failure at any step leaves the old version live.
6. Generate the summary and report any unreadable pages.

### Answering a question

1. Rewrite follow-ups into a standalone query using the chat history.
2. Run vector and keyword search, both filtered by user\_id and active versions inside the query. Merge with reciprocal rank fusion, then rerank with a small Gemini model.
3. If the best score is below a threshold, return "I couldn't find this in your documents" without calling the answer model.
4. Otherwise the model receives the passages as delimited data, with no tools, and returns structured output: statements, each tagged with passage ids.
5. The server checks that every id was actually retrieved and that each statement is supported by its passage. Anything that fails is dropped; if nothing survives, the answer becomes a refusal.
6. The client renders plain text with citation chips that open the PDF at the right page.

## Proof it works

- **Isolation test:** user B cannot retrieve user A's content through search, files or citations.
- **Delete test:** after deleting a document, nothing remains in any table, index or file.
- **Eval script:** questions with known answers, plus unanswerable questions and documents containing injected instructions. Reports answer accuracy, citation accuracy and refusal rate.

## Submission

The repo without secrets, a README with run instructions and reasoning (what is included, what is left out and why, known limitations), and this plan.
