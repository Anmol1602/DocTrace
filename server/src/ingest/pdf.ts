import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { ExtractedBlock, ExtractionResult } from './types.js';

interface RawGlyphItem {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  isBold: boolean;
}

interface CellSegment {
  xStart: number;
  xEnd: number;
  text: string;
}

interface VisualRow {
  y: number;
  fontSize: number;
  isBold: boolean;
  items: RawGlyphItem[];
  cells: CellSegment[];
  fullText: string;
}

const MIN_READABLE_CHARS = 25;

function median(nums: number[]): number {
  if (nums.length === 0) return 12;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function buildRowCells(items: RawGlyphItem[], fontSize: number): CellSegment[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const cells: CellSegment[] = [];
  const columnGapThreshold = Math.max(14, fontSize * 1.35);

  let currentText = sorted[0].text;
  let currentStart = sorted[0].x;
  let currentEnd = sorted[0].x + Math.max(sorted[0].width, fontSize * 0.4);

  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i];
    const gap = item.x - currentEnd;
    if (gap >= columnGapThreshold) {
      cells.push({
        xStart: currentStart,
        xEnd: currentEnd,
        text: currentText.replace(/\s+/g, ' ').trim(),
      });
      currentText = item.text;
      currentStart = item.x;
      currentEnd = item.x + Math.max(item.width, fontSize * 0.4);
    } else {
      const needsSpace =
        gap > fontSize * 0.15 &&
        !currentText.endsWith(' ') &&
        !item.text.startsWith(' ');
      currentText += (needsSpace ? ' ' : '') + item.text;
      currentEnd = Math.max(currentEnd, item.x + Math.max(item.width, fontSize * 0.4));
    }
  }

  cells.push({
    xStart: currentStart,
    xEnd: currentEnd,
    text: currentText.replace(/\s+/g, ' ').trim(),
  });

  return cells.filter((c) => c.text.length > 0);
}

function groupIntoRows(items: RawGlyphItem[]): VisualRow[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Array<{ ySum: number; count: number; yRef: number; items: RawGlyphItem[] }> = [];

  for (const item of sorted) {
    const yTol = Math.max(3, item.fontSize * 0.45);
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.yRef - item.y) <= yTol) {
      last.items.push(item);
      last.ySum += item.y;
      last.count += 1;
      last.yRef = last.ySum / last.count;
    } else {
      rows.push({ ySum: item.y, count: 1, yRef: item.y, items: [item] });
    }
  }

  return rows.map((r) => {
    const avgFontSize = median(r.items.map((i) => i.fontSize));
    const boldChars = r.items.filter((i) => i.isBold).reduce((s, i) => s + i.text.trim().length, 0);
    const totalChars = r.items.reduce((s, i) => s + i.text.trim().length, 0);
    const cells = buildRowCells(r.items, avgFontSize);
    const fullText = cells.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
    return {
      y: r.yRef,
      fontSize: avgFontSize,
      isBold: totalChars > 0 && boldChars / totalChars >= 0.7,
      items: r.items,
      cells,
      fullText,
    };
  });
}

/**
 * Cluster cell x-starts across a candidate run of rows to verify consistent column alignment.
 * Returns sorted column anchor x-positions if >= 2 columns align across >= 3 rows, else null.
 */
function detectColumnAnchors(candidateRows: VisualRow[]): number[] | null {
  if (candidateRows.length < 3) return null;
  const xTol = 20;
  const clusters: Array<{ sum: number; count: number; center: number }> = [];

  for (const row of candidateRows) {
    if (row.cells.length < 2) return null;
    for (const cell of row.cells) {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < clusters.length; i++) {
        const d = Math.abs(clusters[i].center - cell.xStart);
        if (d <= xTol && d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        const c = clusters[bestIdx];
        c.sum += cell.xStart;
        c.count += 1;
        c.center = c.sum / c.count;
      } else {
        clusters.push({ sum: cell.xStart, count: 1, center: cell.xStart });
      }
    }
  }

  const minRowSupport = Math.max(2, Math.ceil(candidateRows.length * 0.6));
  const strongAnchors = clusters
    .filter((c) => c.count >= minRowSupport)
    .map((c) => c.center)
    .sort((a, b) => a - b);

  if (strongAnchors.length < 2 || strongAnchors.length > 16) {
    return null;
  }

  // Ensure every row maps cleanly into those column anchors without wild extra columns
  let alignedRows = 0;
  for (const row of candidateRows) {
    const matched = row.cells.every((cell) =>
      strongAnchors.some((anchor) => Math.abs(anchor - cell.xStart) <= xTol * 1.4)
    );
    if (matched) alignedRows++;
  }

  if (alignedRows < 3 || alignedRows / candidateRows.length < 0.75) {
    return null;
  }
  return strongAnchors;
}

function formatTableRows(rows: VisualRow[], anchors: number[]): { header: string[]; body: string[]; text: string } {
  const mapRowToCols = (row: VisualRow): string[] => {
    const cols = new Array<string>(anchors.length).fill('');
    for (const cell of row.cells) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < anchors.length; i++) {
        const d = Math.abs(anchors[i] - cell.xStart);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const clean = cell.text.replace(/\|/g, '\\|');
      cols[bestIdx] = cols[bestIdx] ? `${cols[bestIdx]} ${clean}` : clean;
    }
    return cols;
  };

  const toPipeRow = (cols: string[]) => `| ${cols.join(' | ')} |`;
  const headerCols = mapRowToCols(rows[0]);
  const separator = `| ${anchors.map(() => '---').join(' | ')} |`;
  const header = [toPipeRow(headerCols), separator];
  const body = rows.slice(1).map((r) => toPipeRow(mapRowToCols(r)));
  return {
    header,
    body,
    text: [...header, ...body].join('\n'),
  };
}

function detectPageTables(rows: VisualRow[]): Array<{ startIdx: number; endIdx: number; anchors: number[] }> {
  const tables: Array<{ startIdx: number; endIdx: number; anchors: number[] }> = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].cells.length < 2) {
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].cells.length >= 2) {
      if (j > i) {
        const yGap = rows[j - 1].y - rows[j].y;
        const maxGap = Math.max(rows[j - 1].fontSize, rows[j].fontSize) * 3.5;
        if (yGap > maxGap) break;
      }
      j++;
    }
    const run = rows.slice(i, j);
    const anchors = detectColumnAnchors(run);
    if (anchors) {
      tables.push({ startIdx: i, endIdx: j - 1, anchors });
      i = j;
    } else {
      i++;
    }
  }
  return tables;
}

export async function extractPdf(buffer: Buffer): Promise<ExtractionResult> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: false,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pageCount = pdfDoc.numPages;
    const perPageRows: VisualRow[][] = [];
    const allBodySizes: number[] = [];

    for (let p = 1; p <= pageCount; p++) {
      const page = await pdfDoc.getPage(p);
      const content = await page.getTextContent();
      const styles = (content.styles ?? {}) as Record<string, { fontFamily?: string }>;
      const items: RawGlyphItem[] = [];

      for (const raw of content.items) {
        if (!('str' in raw)) continue;
        const text = raw.str;
        if (!text || text.trim().length === 0) continue;
        const t = raw.transform as number[];
        const fontSize = Math.round((Math.hypot(t[0], t[1]) || raw.height || 12) * 10) / 10;
        const fontFamily = styles[raw.fontName]?.fontFamily ?? '';
        const isBold = /bold|black|heavy|semibold|demibold|medium/i.test(
          `${raw.fontName} ${fontFamily}`
        );
        items.push({
          text,
          x: t[4],
          y: t[5],
          width: raw.width ?? 0,
          fontSize,
          isBold,
        });
        allBodySizes.push(fontSize);
      }

      const rows = groupIntoRows(items);
      perPageRows.push(rows);
      page.cleanup();
    }

    const bodyFontSize = median(allBodySizes);
    const unreadablePages: number[] = [];
    const blocks: ExtractedBlock[] = [];
    let currentHeading = '';

    for (let pageIdx = 0; pageIdx < pageCount; pageIdx++) {
      const pageNum = pageIdx + 1;
      const rows = perPageRows[pageIdx];
      const totalChars = rows.reduce((sum, r) => sum + r.fullText.replace(/\s+/g, '').length, 0);

      if (totalChars < MIN_READABLE_CHARS) {
        unreadablePages.push(pageNum);
        continue;
      }

      const tables = detectPageTables(rows);
      const tableAtStart = new Map<number, { endIdx: number; anchors: number[] }>();
      for (const t of tables) {
        tableAtStart.set(t.startIdx, { endIdx: t.endIdx, anchors: t.anchors });
      }

      let proseBuffer: string[] = [];
      const flushProse = () => {
        const joined = proseBuffer.join('\n').trim();
        if (joined.length > 0) {
          blocks.push({
            pageStart: pageNum,
            pageEnd: pageNum,
            heading: currentHeading,
            kind: 'text',
            text: joined,
          });
        }
        proseBuffer = [];
      };

      let rIdx = 0;
      while (rIdx < rows.length) {
        const tableHit = tableAtStart.get(rIdx);
        if (tableHit) {
          flushProse();
          const tableRows = rows.slice(rIdx, tableHit.endIdx + 1);
          const formatted = formatTableRows(tableRows, tableHit.anchors);
          blocks.push({
            pageStart: pageNum,
            pageEnd: pageNum,
            heading: currentHeading,
            kind: 'table',
            text: formatted.text,
            tableHeaderRows: formatted.header,
            tableBodyRows: formatted.body,
          });
          rIdx = tableHit.endIdx + 1;
          continue;
        }

        const row = rows[rIdx];
        const looksLikeHeading =
          row.fullText.length > 0 &&
          row.fullText.length <= 120 &&
          !row.fullText.endsWith('.') &&
          (row.fontSize >= bodyFontSize * 1.18 ||
            (row.isBold && row.fontSize >= bodyFontSize * 0.98 && row.fullText.length <= 80));

        if (looksLikeHeading) {
          flushProse();
          currentHeading = row.fullText;
        } else if (row.fullText.length > 0) {
          // Insert paragraph break when vertical gap is noticeably larger than line height
          if (rIdx > 0 && proseBuffer.length > 0) {
            const prev = rows[rIdx - 1];
            const yGap = prev.y - row.y;
            if (yGap > row.fontSize * 1.75) {
              proseBuffer.push('');
            }
          }
          proseBuffer.push(row.fullText);
        }

        rIdx++;
      }

      flushProse();
    }

    return { pageCount, unreadablePages, blocks };
  } finally {
    await pdfDoc.destroy().catch(() => {});
  }
}
