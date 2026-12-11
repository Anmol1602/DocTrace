import type { ChunkRecordInput, ExtractedBlock } from './types.js';

export interface ChunkerOptions {
  targetChars?: number;
  maxChars?: number;
  overlapChars?: number;
}

// ~500-800 tokens (assuming ~4 chars/token)
const DEFAULT_TARGET_CHARS = 2200;
const DEFAULT_MAX_CHARS = 3000;
const DEFAULT_OVERLAP_CHARS = 320;

interface TextUnit {
  text: string;
  pageStart: number;
  pageEnd: number;
  isOverlap?: boolean;
}

function splitLongParagraph(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const parts: string[] = [];
  let current = '';

  for (const s of sentences) {
    if (s.length > maxChars) {
      if (current) {
        parts.push(current.trim());
        current = '';
      }
      let start = 0;
      while (start < s.length) {
        let end = Math.min(start + maxChars, s.length);
        if (end < s.length) {
          const space = s.lastIndexOf(' ', end);
          if (space > start + Math.floor(maxChars * 0.5)) {
            end = space;
          }
        }
        parts.push(s.slice(start, end).trim());
        start = end;
      }
      continue;
    }

    if (current.length + s.length + 1 > maxChars && current.length > 0) {
      parts.push(current.trim());
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }
  if (current.trim()) {
    parts.push(current.trim());
  }
  return parts;
}

function splitBlockToParagraphUnits(block: ExtractedBlock, maxChars: number): TextUnit[] {
  const rawParas = block.text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const units: TextUnit[] = [];
  for (const p of rawParas) {
    for (const piece of splitLongParagraph(p, maxChars)) {
      units.push({
        text: piece,
        pageStart: block.pageStart,
        pageEnd: block.pageEnd,
      });
    }
  }
  return units;
}

function buildOverlapSuffix(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length <= overlapChars) return '';
  const tail = text.slice(text.length - overlapChars);
  const firstBreak = tail.search(/\s+/);
  if (firstBreak >= 0 && firstBreak < tail.length - 20) {
    return tail.slice(firstBreak).trim();
  }
  return tail.trim();
}

function chunkTableBlock(
  block: ExtractedBlock,
  maxChars: number
): Array<Omit<ChunkRecordInput, 'ordinal'>> {
  if (
    block.text.length <= maxChars ||
    !block.tableHeaderRows ||
    !block.tableBodyRows ||
    block.tableBodyRows.length === 0
  ) {
    return [
      {
        pageStart: block.pageStart,
        pageEnd: block.pageEnd,
        heading: block.heading,
        kind: 'table',
        text: block.text,
      },
    ];
  }

  const headerText = block.tableHeaderRows.join('\n');
  const results: Array<Omit<ChunkRecordInput, 'ordinal'>> = [];
  let currentRows: string[] = [];
  let currentLen = headerText.length;

  for (const row of block.tableBodyRows) {
    const added = row.length + 1;
    if (currentRows.length > 0 && currentLen + added > maxChars) {
      results.push({
        pageStart: block.pageStart,
        pageEnd: block.pageEnd,
        heading: block.heading,
        kind: 'table',
        text: [headerText, ...currentRows].join('\n'),
      });
      currentRows = [row];
      currentLen = headerText.length + added;
    } else {
      currentRows.push(row);
      currentLen += added;
    }
  }

  if (currentRows.length > 0) {
    results.push({
      pageStart: block.pageStart,
      pageEnd: block.pageEnd,
      heading: block.heading,
      kind: 'table',
      text: [headerText, ...currentRows].join('\n'),
    });
  }

  return results;
}

export function chunkBlocks(
  blocks: ExtractedBlock[],
  options?: ChunkerOptions
): ChunkRecordInput[] {
  const targetChars = options?.targetChars ?? DEFAULT_TARGET_CHARS;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const overlapChars = options?.overlapChars ?? DEFAULT_OVERLAP_CHARS;

  const output: ChunkRecordInput[] = [];
  let ordinal = 0;

  let activeHeading = '';
  let activeUnits: TextUnit[] = [];
  let activeLen = 0;

  const flushActiveProse = (carryOverlap: boolean) => {
    const nonOverlapUnits = activeUnits.filter((u) => !u.isOverlap);
    if (nonOverlapUnits.length === 0) {
      activeUnits = [];
      activeLen = 0;
      return;
    }

    const text = activeUnits.map((u) => u.text).join('\n\n').trim();
    if (text.length === 0) {
      activeUnits = [];
      activeLen = 0;
      return;
    }

    const pageStart = nonOverlapUnits[0].pageStart;
    const pageEnd = nonOverlapUnits[nonOverlapUnits.length - 1].pageEnd;
    output.push({
      ordinal: ordinal++,
      pageStart,
      pageEnd,
      heading: activeHeading,
      kind: 'text',
      text,
    });

    if (carryOverlap) {
      const overlap = buildOverlapSuffix(text, overlapChars);
      if (overlap.length > 0) {
        activeUnits = [{ text: overlap, pageStart: pageEnd, pageEnd, isOverlap: true }];
        activeLen = overlap.length;
        return;
      }
    }

    activeUnits = [];
    activeLen = 0;
  };

  for (const block of blocks) {
    if (block.kind === 'table') {
      flushActiveProse(false);
      const tableChunks = chunkTableBlock(block, maxChars);
      for (const tc of tableChunks) {
        output.push({ ordinal: ordinal++, ...tc });
      }
      continue;
    }

    const lastPageEnd =
      activeUnits.length > 0 ? activeUnits[activeUnits.length - 1].pageEnd : block.pageStart;
    const hasHeadingChange = block.heading !== activeHeading;
    const hasPageGap = block.pageStart > lastPageEnd + 1;

    if (activeUnits.length > 0 && (hasHeadingChange || hasPageGap)) {
      flushActiveProse(false);
    }
    activeHeading = block.heading;

    const units = splitBlockToParagraphUnits(block, maxChars);
    for (const unit of units) {
      const sep = activeUnits.length > 0 ? 2 : 0;
      if (activeUnits.length > 0 && activeLen + sep + unit.text.length > targetChars) {
        flushActiveProse(true);
      }
      activeUnits.push(unit);
      activeLen += (activeUnits.length > 1 ? 2 : 0) + unit.text.length;
    }
  }

  flushActiveProse(false);
  return output;
}
