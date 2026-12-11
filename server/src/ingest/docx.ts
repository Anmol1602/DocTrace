import mammoth from 'mammoth';
import type { ExtractedBlock, ExtractionResult } from './types.js';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHtmlTable(tableHtml: string): { header: string[]; body: string[]; text: string } | null {
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rowMatches.length === 0) return null;

  const parsedRows: string[][] = [];
  for (const rm of rowMatches) {
    const cellMatches = [...rm[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
    const cells = cellMatches.map((cm) => stripTags(cm[2]).replace(/\|/g, '\\|'));
    if (cells.length > 0) {
      parsedRows.push(cells);
    }
  }
  if (parsedRows.length === 0) return null;

  const colCount = Math.max(...parsedRows.map((r) => r.length));
  const norm = (row: string[]) => {
    const padded = [...row];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };

  const header = [norm(parsedRows[0]), `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`];
  const body = parsedRows.slice(1).map(norm);
  return {
    header,
    body,
    text: [...header, ...body].join('\n'),
  };
}

export async function extractDocx(buffer: Buffer): Promise<ExtractionResult> {
  const { value: html } = await mammoth.convertToHtml({ buffer });
  const blocks: ExtractedBlock[] = [];
  const headingTrail: string[] = [];

  const getHeading = () => headingTrail.filter(Boolean).join(' > ');

  // Match top-level semantic blocks in order: tables, headings, paragraphs, list items
  const tokenRegex = /<(table|h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let proseLines: string[] = [];

  const flushProse = () => {
    const text = proseLines.join('\n\n').trim();
    if (text.length > 0) {
      blocks.push({
        pageStart: 1,
        pageEnd: 1,
        heading: getHeading(),
        kind: 'text',
        text,
      });
    }
    proseLines = [];
  };

  for (const match of html.matchAll(tokenRegex)) {
    const tag = match[1].toLowerCase();
    const inner = match[2];

    if (tag === 'table') {
      flushProse();
      const parsed = parseHtmlTable(inner);
      if (parsed) {
        blocks.push({
          pageStart: 1,
          pageEnd: 1,
          heading: getHeading(),
          kind: 'table',
          text: parsed.text,
          tableHeaderRows: parsed.header,
          tableBodyRows: parsed.body,
        });
      }
      continue;
    }

    if (tag.startsWith('h')) {
      flushProse();
      const level = Number(tag[1]);
      const title = stripTags(inner);
      if (title) {
        headingTrail.length = level;
        headingTrail[level - 1] = title;
      }
      continue;
    }

    const text = stripTags(inner);
    if (text) {
      proseLines.push(tag === 'li' ? `- ${text}` : text);
    }
  }

  flushProse();

  const totalChars = blocks.reduce((s, b) => s + b.text.replace(/\s+/g, '').length, 0);
  return {
    pageCount: 1,
    unreadablePages: totalChars === 0 ? [1] : [],
    blocks,
  };
}
