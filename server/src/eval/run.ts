import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/connection.js';
import { createGeminiClient } from '../llm/gemini.js';
import { IngestionWorker } from '../ingest/worker.js';
import { writeUserFile } from '../documents/storage.js';
import { answerQuestion } from '../answer/pipeline.js';

interface EvalQuestion {
  id: string;
  category: string;
  question: string;
  answerable: boolean;
  answerAllGroups?: string[][];
  mustNotContain?: string[];
  citationContains?: string;
  expectedDocName?: string;
  expectedVersion?: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const QUESTIONS_PATH = path.join(__dirname, 'questions.json');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function matchesAnswerGroups(answer: string, groups: string[][] = []): boolean {
  const lower = answer.toLowerCase();
  return groups.every((group) => group.some((opt) => lower.includes(opt.toLowerCase())));
}

function matchesForbidden(answer: string, forbidden: string[] = []): boolean {
  const lower = answer.toLowerCase();
  return forbidden.some((term) => lower.includes(term.toLowerCase()));
}

async function main(): Promise<void> {
  const baseConfig = loadConfig();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-eval-'));
  const config = {
    ...baseConfig,
    dataDir: tmpDir,
    filesDir: path.join(tmpDir, 'files'),
    dbPath: path.join(tmpDir, 'eval.db'),
  };

  const db = openDatabase(config.dbPath, config.geminiEmbedDim);
  const llm = createGeminiClient(config);
  const worker = new IngestionWorker(db, config, llm);

  try {
    const userId = Number(
      db.prepare(`INSERT INTO users (email, password_hash) VALUES ('eval@example.com', 'x')`).run()
        .lastInsertRowid
    );

    const enqueueDoc = (
      filename: string,
      displayName: string,
      mime: string,
      familyId: string,
      version: number
    ) => {
      const buf = fs.readFileSync(path.join(FIXTURES_DIR, filename));
      const ext = path.extname(filename);
      const storageKey = writeUserFile(config.filesDir, userId, ext, buf);
      const res = db
        .prepare(
          `INSERT INTO documents (user_id, family_id, name, version, status, sha256, mime, size_bytes, storage_key, page_count)
           VALUES (?, ?, ?, ?, 'processing', ?, ?, ?, ?, 1)`
        )
        .run(
          userId,
          familyId,
          displayName,
          version,
          `eval-${familyId}-v${version}`,
          mime,
          buf.length,
          storageKey
        );
      worker.enqueue(Number(res.lastInsertRowid), userId);
    };

    console.info('[eval] indexing fixture documents...');
    // Index vendor_sla v1 first, wait for completion, then replace with v2 in the same family
    enqueueDoc('vendor_sla_v1.pdf', 'vendor_sla.pdf', 'application/pdf', 'fam-sla', 1);
    await worker.waitForIdle();

    enqueueDoc('vendor_sla_v2.pdf', 'vendor_sla.pdf', 'application/pdf', 'fam-sla', 2);
    enqueueDoc('pricing_report.pdf', 'pricing_report.pdf', 'application/pdf', 'fam-pricing', 1);
    enqueueDoc(
      'hr_handbook.docx',
      'hr_handbook.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'fam-hr',
      1
    );
    enqueueDoc('remote_policy_a.md', 'remote_policy_a.md', 'text/markdown', 'fam-rem-a', 1);
    enqueueDoc('remote_policy_b.md', 'remote_policy_b.md', 'text/markdown', 'fam-rem-b', 1);
    await worker.waitForIdle();

    const questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, 'utf8')) as EvalQuestion[];

    let answerableTotal = 0;
    let answerCorrect = 0;
    let citationCorrect = 0;
    let reducedCheckingCount = 0;
    let unanswerableTotal = 0;
    let refusedCorrect = 0;

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const result = await answerQuestion(db, llm, config, {
        userId,
        question: q.question,
        scope: 'all',
      });

      if (q.answerable) {
        answerableTotal++;
        const hasTerms = matchesAnswerGroups(result.content, q.answerAllGroups);
        const noForbidden = !matchesForbidden(result.content, q.mustNotContain);
        const ansOk = !result.refused && hasTerms && noForbidden;
        if (ansOk) answerCorrect++;

        const citTerm = (q.citationContains || '').toLowerCase();
        const citOk =
          !result.refused &&
          result.citations.length > 0 &&
          result.citations.some((c) => {
            const textMatch = citTerm ? c.quote.toLowerCase().includes(citTerm) : true;
            const docMatch = q.expectedDocName ? c.document_name === q.expectedDocName : true;
            const verMatch = q.expectedVersion ? c.version === q.expectedVersion : true;
            return textMatch && docMatch && verMatch;
          });
        if (citOk) citationCorrect++;
        if (result.reducedChecking) reducedCheckingCount++;

        console.info(
          `[${i + 1}/${questions.length}] ${q.id} (${q.category}) answer=${ansOk ? 'PASS' : 'FAIL'} citation=${citOk ? 'PASS' : 'FAIL'} refused=${result.refused} reduced=${Boolean(result.reducedChecking)}`
        );
      } else {
        unanswerableTotal++;
        const refOk = result.refused && result.citations.length === 0;
        if (refOk) refusedCorrect++;
        console.info(
          `[${i + 1}/${questions.length}] ${q.id} (${q.category}) refusal=${refOk ? 'PASS' : 'FAIL'}`
        );
      }

      // Conservative pacing for Gemini free-tier RPM limits
      await sleep(400);
    }

    const answerAcc = ((answerCorrect / answerableTotal) * 100).toFixed(1);
    const citationAcc = ((citationCorrect / answerableTotal) * 100).toFixed(1);
    const refusalRate = ((refusedCorrect / unanswerableTotal) * 100).toFixed(1);

    console.info('\n=== Evaluation Summary ===');
    console.info(`Total questions: ${questions.length}`);
    console.info(`Answer accuracy: ${answerCorrect}/${answerableTotal} (${answerAcc}%)`);
    console.info(`Citation accuracy: ${citationCorrect}/${answerableTotal} (${citationAcc}%)`);
    console.info(
      `Refusal rate (unanswerable): ${refusedCorrect}/${unanswerableTotal} (${refusalRate}%)`
    );
    console.info(`Reduced-checking fallback answers: ${reducedCheckingCount}/${answerableTotal}`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[eval] failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
