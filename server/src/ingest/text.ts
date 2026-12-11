import type { ExtractedBlock, ExtractionResult } from './types.js';

function isMarkdownPipeRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.slice(1, -1).includes('|');
}

function isMarkdownSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  return /^\|(\s*:?-{3,}:?\s*\|)+$/.test(trimmed);
}

export function extractTextDocument(buffer: Buffer, isMarkdown: boolean): ExtractionResult {
  const raw = buffer.toString('utf8').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const blocks: ExtractedBlock[] = [];
  const headingTrail: string[] = [];
  let proseLines: string[] = [];

  const getHeading = () => headingTrail.filter(Boolean).join(' > ');
  const flushProse = () => {
    const text = proseLines.join('\n').trim();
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

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (isMarkdown) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (headingMatch) {
        flushProse();
        const level = headingMatch[1].length;
        const title = headingMatch[2].trim();
        headingTrail.length = level;
        headingTrail[level - 1] = title;
        i++;
        continue;
      }

      if (
        i + 1 < lines.length &&
        isMarkdownPipeRow(line) &&
        isMarkdownSeparatorRow(lines[i + 1])
      ) {
        flushProse();
        const header = [line.trim(), lines[i + 1].trim()];
        const body: string[] = [];
        let j = i + 2;
        while (j < lines.length && isMarkdownPipeRow(lines[j])) {
          body.push(lines[j].trim());
          j++;
        }
        blocks.push({
          pageStart: 1,
          pageEnd: 1,
          heading: getHeading(),
          kind: 'table',
          text: [...header, ...body].join('\n'),
          tableHeaderRows: header,
          tableBodyRows: body,
        });
        i = j;
        continue;
      }
    }

    proseLines.push(line);
    i++;
  }

  flushProse();

  const totalChars = blocks.reduce((s, b) => s + b.text.replace(/\s+/g, '').length, 0);
  return {
    pageCount: 1,
    unreadablePages: totalChars === 0 ? [1] : [],
    blocks,
  };
}
