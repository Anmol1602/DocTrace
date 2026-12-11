import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
        if (pkg.workspaces) {
          return dir;
        }
      } catch {
        // continue walking
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir, '..', '..');
}

export const REPO_ROOT = findRepoRoot(__dirname);

const EnvSchema = z.object({
  GEMINI_API_KEY: z.string().trim().min(1, 'GEMINI_API_KEY is required'),
  GEMINI_GEN_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_FAST_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_VERIFY_MODEL: z.string().trim().min(1).optional(),
  GEMINI_EMBED_MODEL: z.string().trim().min(1).default('gemini-embedding-001'),
  GEMINI_EMBED_DIM: z.coerce.number().int().min(128).max(3072).default(768),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATA_DIR: z.string().trim().min(1).default('./data'),
  MAX_UPLOAD_MB: z.coerce.number().positive().max(200).default(25),
  MAX_PDF_PAGES: z.coerce.number().int().positive().max(2000).default(300),
  MIN_RELEVANCE: z.coerce.number().min(0).max(1).default(0.45),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});

export interface AppConfig {
  repoRoot: string;
  webDir: string;
  geminiApiKey: string;
  geminiGenModel: string;
  geminiFastModel: string;
  geminiVerifyModel: string;
  geminiEmbedModel: string;
  geminiEmbedDim: number;
  port: number;
  dataDir: string;
  filesDir: string;
  dbPath: string;
  maxUploadBytes: number;
  maxPdfPages: number;
  minRelevance: number;
  nodeEnv: 'development' | 'production' | 'test';
  isProd: boolean;
}

export function loadConfig(envInput?: Record<string, string | undefined>): AppConfig {
  if (!envInput) {
    dotenv.config({ path: path.join(REPO_ROOT, '.env') });
  }
  const source = envInput ?? process.env;
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const missingKey = parsed.error.issues.some((i) => i.path[0] === 'GEMINI_API_KEY');
    if (missingKey) {
      console.error('Missing GEMINI_API_KEY. Copy .env.example to .env and set GEMINI_API_KEY.');
    } else {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      console.error(`Invalid configuration: ${msg}`);
    }
    if (!envInput) {
      process.exit(1);
    }
    throw new Error('Invalid configuration');
  }

  const v = parsed.data;
  const dataDir = path.isAbsolute(v.DATA_DIR) ? v.DATA_DIR : path.resolve(REPO_ROOT, v.DATA_DIR);
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  return {
    repoRoot: REPO_ROOT,
    webDir: path.join(REPO_ROOT, 'web'),
    geminiApiKey: v.GEMINI_API_KEY,
    geminiGenModel: v.GEMINI_GEN_MODEL,
    geminiFastModel: v.GEMINI_FAST_MODEL,
    geminiVerifyModel: v.GEMINI_VERIFY_MODEL || v.GEMINI_GEN_MODEL,
    geminiEmbedModel: v.GEMINI_EMBED_MODEL,
    geminiEmbedDim: v.GEMINI_EMBED_DIM,
    port: v.PORT,
    dataDir,
    filesDir,
    dbPath: path.join(dataDir, 'app.db'),
    maxUploadBytes: Math.floor(v.MAX_UPLOAD_MB * 1024 * 1024),
    maxPdfPages: v.MAX_PDF_PAGES,
    minRelevance: v.MIN_RELEVANCE,
    nodeEnv: v.NODE_ENV,
    isProd: v.NODE_ENV === 'production',
  };
}
