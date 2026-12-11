# DocTrace: Chat with your documents

Upload PDFs, DOCX, TXT or MD files and ask questions in plain language. Every answer shows where it came from, and the app says so when it can't find an answer.

## Run it
1. `cp .env.example .env` and set `GEMINI_API_KEY` (model settings are explained in `.env.example`).
2. `npm install && npm start` (requires Node.js `>=20.0.0`, tested on `v20.20.2` and `v22.24.0`; `v18.20.4` also runs with `EBADENGINE` warnings).
3. Open `http://localhost:3000` (or the URL printed in the terminal) and sign up.

Tests: `npm test`. Evaluation: `npm run eval`.

### Environment variables
| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Google Gemini API key; server exits on boot if missing. |
| `GEMINI_GEN_MODEL` | `gemini-3.5-flash-lite` | Model used for structured answer generation (retries with backoff on `503`/`429` and falls back to `GEMINI_FAST_MODEL` after repeated failures). |
| `GEMINI_FAST_MODEL` | `gemini-3.5-flash-lite` | Fast model for upload summaries, follow-up query rewrites, passage reranking, and fallback. |
| `GEMINI_VERIFY_MODEL` | `gemini-3-flash-preview` | Stronger model for the second-pass claim verifier (defaults to `GEMINI_GEN_MODEL` if omitted; falls back to `GEMINI_FAST_MODEL` after repeated `503`/`429` failures). |
| `GEMINI_EMBED_MODEL` | `gemini-embedding-001` | Gemini embedding model (`gemini-embedding-001` or `gemini-embedding-2`). |
| `GEMINI_EMBED_DIM` | `768` | Vector size stored in `sqlite-vec` (`768`, `1536`, or `3072`). **Changing this after documents are indexed requires re-indexing or resetting `data/`.** |
| `PORT` | `3000` | Single HTTP port where Express serves `/api/*` and hosts Next.js. |
| `DATA_DIR` | `./data` | Directory holding `app.db` and `files/<user_id>/`. |
| `MAX_UPLOAD_MB` | `25` | Maximum upload size in MB. |
| `MAX_PDF_PAGES` | `300` | Maximum PDF page count checked synchronously before queuing. |
| `MIN_RELEVANCE` | `0.45` | Minimum reranker score (`0.0`–`1.0`) needed before answering instead of refusing. |

## How it works
DocTrace runs as a single-origin Node.js TypeScript application (Express hosting Next.js and Tailwind on one port) backed by SQLite with FTS5 and `sqlite-vec`.

1. **Upload & validation:** Uploads are checked synchronously for extension, magic bytes/structure, byte limit, and PDF page limit before returning `202` and queueing background ingestion. Duplicate SHA-256 hashes return `409`; matching filenames with new content prompt whether to replace as a new version.
2. **Extraction & chunking:** PDFs are extracted page-by-page with `pdfjs-dist` coordinates to detect headings, flag unreadable/scanned pages, and keep clean tables intact (splitting oversized tables by row with headers repeated). DOCX uses `mammoth`; TXT/MD are parsed directly into ~500–800 token section-aware chunks.
3. **Indexing & versioning:** Chunks are prefixed with document name and section heading, embedded via Gemini with L2 normalization, summarized, and written atomically alongside FTS5 and `chunk_vec` (`is_active = 1`) rows. Previous versions are marked `archived` and flipped to `is_active = 0` inside the same transaction.
4. **Hybrid search & rerank:** Follow-ups are rewritten using recent history, searched in parallel with `sqlite-vec` KNN (`k = 30`) and FTS5 `bm25` (`LIMIT 30`) filtered inside SQL by `user_id`, active status, and conversation scope, fused via Reciprocal Rank Fusion, and scored by `GEMINI_FAST_MODEL`. Weak results below `MIN_RELEVANCE` refuse immediately.
5. **Verified answers:** The generation model receives only delimited `<passage>` blocks (no tools) and outputs JSON statements with `passage_ids`. The server checks that every ID came from retrieved passages, blocks links/images, runs a second claim-verification pass (`GEMINI_VERIFY_MODEL`), builds quotes directly from stored chunks, and streams progress steps before the verified answer.

```mermaid
flowchart LR
  U[Upload PDF/DOCX/TXT/MD] --> V[Magic-byte, size & page check]
  V --> Q[In-process sequential worker]
  Q --> E[Extract tables, headings & chunks]
  E --> DB[(SQLite: chunks, FTS5, chunk_vec)]
  Ask[User Question] --> RW[Follow-up rewrite]
  RW --> HS[Vector KNN + FTS5 filtered by user_id & scope]
  HS --> RRF[RRF merge + Fast-model rerank]
  RRF -->|score < MIN_RELEVANCE| Ref[Refuse safely]
  RRF -->|score >= MIN_RELEVANCE| Gen[Structured JSON Answer]
  Gen --> Ver[ID check + Link block + Claim verifier]
  Ver --> SSE[SSE progress + Cited plain-text answer]
```

## How each early-user concern is handled
| Concern | What the app does |
| --- | --- |
| Wrong answers / sources | Answers only from retrieved passages, checked on the server; citations open the original page; refuses when evidence is weak |
| Privacy | Per-user filtering inside every query, authenticated file access, no document text in logs, isolation test |
| New versions | Only the latest ready version is searched; old versions archived; no half-old state |
| Long PDFs with tables | Page-aware extraction, tables kept whole with headers repeated, unreadable pages reported |
| Unknown document contents | Text treated as untrusted data, plain-text rendering, upload validation, summary on upload |
| Deletion | Hard delete of file, chunks, vectors, keyword entries and summary |

## What is included, and what I left out
- **Included:** Email/password auth (`argon2id`, hashed `HttpOnly; SameSite=Lax` cookie sessions, rate limiting, CSRF origin checks), PDF/DOCX/TXT/MD upload validation, page-aware table/heading chunking, unreadable-page warnings, version replacement with atomic cutover, hybrid vector + FTS5 + RRF + LLM rerank, server-verified cited SSE answers, PDF `#page=N` + non-PDF passage viewer & download, hard delete & account wipe.
- **Left out on purpose:**
  - *Team sharing:* expands cross-user access-control and cache-isolation surface significantly.
  - *OAuth:* adds external identity/token lifecycle complexity unnecessary for single-owner private docs.
  - *Other file types:* beyond PDF/DOCX/TXT/MD increases parser attack surface and edge-case extraction errors.
  - *Agents and tool use:* adds prompt-injection and exfiltration risk without helping grounded document Q&A accuracy.
  - *Billing:* out of scope for validating core RAG accuracy and privacy.
  - *Multi-language:* retrieval tuning, stopwords, and evaluation fixtures target English in v1.

## Privacy notes
- Data lives in `data/` (`data/app.db` and `data/files/<user_id>/`) on the machine running the app.
- Passages relevant to a question (and an excerpt on upload for summarization) are sent to Google's Gemini API to produce summaries, embeddings, rerank scores, answers, and verification checks. This project was built and evaluated on the **Gemini API free tier**, where **inputs and outputs may be used by Google** to improve its products. Check Google's current Gemini API terms for how each tier handles data, and use a paid key if your documents are confidential.
- Deleting a document version (or `?family=true`) hard-deletes the stored file, `documents` row (including summary), `chunks`, `chunks_fts`, and `chunk_vec` entries in one transaction and redacts stored quote text in chat history (`Source deleted`). Deleting an account wipes the user, sessions, documents, chunks, indexes, conversations, messages, and files directory.

## Evaluation results
> Note: The evaluation questions ([questions.json](server/src/eval/questions.json)) and fixture documents ([eval/fixtures/](server/src/eval/fixtures)) were written by the AI agent as a synthetic benchmark rather than an independent human dataset. Additionally, while `GEMINI_VERIFY_MODEL=gemini-3-flash-preview` is configured as a stronger claim-verification model than `GEMINI_GEN_MODEL=gemini-3.5-flash-lite`, on the free tier `gemini-3-flash-preview` hits quota limits quickly (~15 requests), after which the server falls back to `GEMINI_FAST_MODEL` (`gemini-3.5-flash-lite`), meaning generation and verification share `gemini-3.5-flash-lite` under free-tier quota fallback or when `GEMINI_VERIFY_MODEL` is unset.

Results from running `npm run eval` (30 questions across PDF tables, multi-page PDFs, DOCX, conflicting MD policies, versioned SLAs, prompt-injected text, and 6 unanswerable questions. A later rerun was interrupted by Gemini API timeouts on the free tier.):

```text
=== Evaluation Summary ===
Total questions: 30
Answer accuracy: 24/24 (100.0%)
Citation accuracy: 24/24 (100.0%)
Refusal rate (unanswerable): 6/6 (100.0%)
```

What I learned:
- Combining FTS5 keyword search with `sqlite-vec` cosine KNN via RRF rescues exact clause IDs (`Clause 9.3.2`, `4.2.1`) and table values that dense vectors alone can rank inconsistently.
- Enforcing `is_active` and `document_id` metadata filters directly inside `vec0` KNN queries prevents archived versions or out-of-scope docs from crowding out relevant top-`k` hits.
- On the Gemini free tier, `gemini-3.6-flash` and `gemini-3.8-flash` frequently return `503 UNAVAILABLE` during demand spikes; pairing exponential backoff with `gemini-3.5-flash-lite` as a reliable default/fallback kept verification fast and consistent.

## Known limitations
- Messy or merged-cell PDF tables may be extracted poorly.
- No OCR: scanned pages are reported as unreadable.
- Ingestion runs in the same process, one document at a time.
- SQLite is fine for this scale; a larger deployment would need a different store.

## What I would do next
1. Optional OCR fallback (e.g., Tesseract or multimodal page transcription) for flagged unreadable pages.
2. Separate background job queue (Redis/BullMQ or worker process) for concurrent multi-user ingestion.
3. Per-user encryption at rest for files stored under `data/files/<user_id>/`.
4. Vector store migration path (e.g., pgvector) and background re-indexing command when `GEMINI_EMBED_DIM` changes.

## AI tools used
Antigravity (powered by Google Gemini) assisted in scaffolding, implementing the TypeScript server and Next.js frontend, writing the test suite and the 30-question eval harness, and running browser and API checks. I made the architecture decisions, reviewed the code, ran the tests and eval, and tested the app manually myself.
