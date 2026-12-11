import { extractPdf } from './pdf.js';
import { extractDocx } from './docx.js';
import { extractTextDocument } from './text.js';
import { chunkBlocks, type ChunkerOptions } from './chunker.js';
import type { ChunkRecordInput, ExtractionResult } from './types.js';

export async function extractDocument(buffer: Buffer, mime: string): Promise<ExtractionResult> {
  if (mime === 'application/pdf') {
    return extractPdf(buffer);
  }
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return extractDocx(buffer);
  }
  if (mime === 'text/markdown') {
    return extractTextDocument(buffer, true);
  }
  return extractTextDocument(buffer, false);
}

export async function extractAndChunkDocument(
  buffer: Buffer,
  mime: string,
  options?: ChunkerOptions
): Promise<{
  pageCount: number;
  unreadablePages: number[];
  chunks: ChunkRecordInput[];
}> {
  const extracted = await extractDocument(buffer, mime);
  const chunks = chunkBlocks(extracted.blocks, options);
  return {
    pageCount: extracted.pageCount,
    unreadablePages: extracted.unreadablePages,
    chunks,
  };
}
