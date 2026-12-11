import { describe, expect, it } from 'vitest';
import { extractAndChunkDocument } from '../ingest/extract.js';
import { buildSimpleDocx, buildSimplePdf } from './helpers/fixtures.js';

describe('M3: extraction and chunking', () => {
  it('extracts plain prose PDF with headings, page ranges, and overlap', async () => {
    const p1Lines = [
      'Employees receive annual leave accrued monthly across each active calendar.',
      'Unused leave days roll over up to five days per calendar year automatically.',
      'Managers review holiday requests within three business days of submission.',
      'Extended medical leave requires documentation from a licensed practitioner.',
    ];
    const p2Lines = [
      'Parental leave provides twelve weeks of fully paid time off after tenure.',
      'Bereavement leave grants five paid days for immediate family emergencies.',
      'Sabbatical eligibility starts after five continuous years of employment.',
      'All leave balances appear on monthly payroll statements for verification.',
    ];
    const page1Items = [
      { text: '1. Leave Policy', x: 72, y: 740, size: 18, bold: true },
      ...p1Lines.map((line, i) => ({ text: line, x: 72, y: 700 - i * 15, size: 11 })),
      ...p2Lines.map((line, i) => ({ text: line, x: 72, y: 610 - i * 15, size: 11 })),
    ];
    const page2Items = [
      { text: '2. Expense Reimbursement', x: 72, y: 740, size: 18, bold: true },
      {
        text: 'Travel receipts must be submitted within thirty days of trip completion.',
        x: 72,
        y: 700,
        size: 11,
      },
    ];

    const pdf = buildSimplePdf([page1Items, page2Items]);
    const res = await extractAndChunkDocument(pdf, 'application/pdf', {
      targetChars: 350,
      maxChars: 500,
      overlapChars: 60,
    });

    expect(res.pageCount).toBe(2);
    expect(res.unreadablePages).toEqual([]);
    expect(res.chunks.length).toBeGreaterThanOrEqual(3);

    const leaveChunks = res.chunks.filter((c) => c.heading === '1. Leave Policy');
    expect(leaveChunks.length).toBeGreaterThanOrEqual(2);
    expect(leaveChunks[0].pageStart).toBe(1);

    const expenseChunks = res.chunks.filter((c) => c.heading === '2. Expense Reimbursement');
    expect(expenseChunks.length).toBe(1);
    expect(expenseChunks[0].pageStart).toBe(2);
    expect(expenseChunks[0].text).toContain('thirty days');
  });

  it('merges cross-page prose under the same heading and splits mid-page at a new heading', async () => {
    const pdf = buildSimplePdf([
      [
        { text: 'Section A: Onboarding', x: 72, y: 740, size: 18, bold: true },
        { text: 'New hires receive hardware on day one of orientation.', x: 72, y: 700, size: 11 },
      ],
      [
        // Continues Section A from Page 1 onto Page 2, then starts Section B mid-page 2
        { text: 'Security training must finish during the first week.', x: 72, y: 730, size: 11 },
        { text: 'Section B: Travel', x: 72, y: 660, size: 18, bold: true },
        { text: 'Flights require advance director signoff before booking.', x: 72, y: 620, size: 11 },
      ],
      [
        // Continues Section B onto Page 3
        { text: 'Meal receipts under seventy dollars do not need itemization.', x: 72, y: 730, size: 11 },
      ],
    ]);

    const res = await extractAndChunkDocument(pdf, 'application/pdf');
    expect(res.chunks.length).toBe(2);
    expect(res.chunks[0].heading).toBe('Section A: Onboarding');
    expect(res.chunks[0].pageStart).toBe(1);
    expect(res.chunks[0].pageEnd).toBe(2);
    expect(res.chunks[0].text).toContain('orientation');
    expect(res.chunks[0].text).toContain('first week');

    expect(res.chunks[1].heading).toBe('Section B: Travel');
    expect(res.chunks[1].pageStart).toBe(2);
    expect(res.chunks[1].pageEnd).toBe(3);
    expect(res.chunks[1].text).toContain('director signoff');
    expect(res.chunks[1].text).toContain('seventy dollars');
  });

  it('keeps clean PDF tables intact and repeats header when splitting large tables', async () => {
    const tableItems: Array<{ text: string; x: number; y: number; size: number; bold?: boolean }> = [
      { text: 'Quarterly Revenue Report', x: 72, y: 750, size: 16, bold: true },
      { text: 'Region', x: 72, y: 710, size: 11, bold: true },
      { text: 'Q1 Revenue', x: 240, y: 710, size: 11, bold: true },
      { text: 'Q2 Revenue', x: 400, y: 710, size: 11, bold: true },
    ];

    const regions = [
      ['North America', '$1,200,000', '$1,350,000'],
      ['Europe', '$890,000', '$940,000'],
      ['Asia Pacific', '$620,000', '$710,000'],
      ['Latin America', '$310,000', '$355,000'],
      ['Middle East', '$210,000', '$240,000'],
      ['Africa', '$140,000', '$165,000'],
    ];

    regions.forEach((row, idx) => {
      const y = 688 - idx * 20;
      tableItems.push({ text: row[0], x: 72, y, size: 11 });
      tableItems.push({ text: row[1], x: 240, y, size: 11 });
      tableItems.push({ text: row[2], x: 400, y, size: 11 });
    });

    const pdf = buildSimplePdf([tableItems]);

    // 1. Intact table under normal maxChars
    const intact = await extractAndChunkDocument(pdf, 'application/pdf');
    const tableChunks = intact.chunks.filter((c) => c.kind === 'table');
    expect(tableChunks.length).toBe(1);
    expect(tableChunks[0].heading).toBe('Quarterly Revenue Report');
    expect(tableChunks[0].text).toContain('| Region | Q1 Revenue | Q2 Revenue |');
    expect(tableChunks[0].text).toContain('| North America | $1,200,000 | $1,350,000 |');
    expect(tableChunks[0].text).toContain('| Africa | $140,000 | $165,000 |');

    // 2. Oversized table split by rows repeats header in every piece
    const splitRes = await extractAndChunkDocument(pdf, 'application/pdf', {
      targetChars: 220,
      maxChars: 240,
      overlapChars: 30,
    });
    const splitTables = splitRes.chunks.filter((c) => c.kind === 'table');
    expect(splitTables.length).toBeGreaterThanOrEqual(2);
    for (const piece of splitTables) {
      expect(piece.text.startsWith('| Region | Q1 Revenue | Q2 Revenue |')).toBe(true);
    }
  });

  it('reports unreadable/scanned pages instead of silently dropping them', async () => {
    const mixedScanPdf = buildSimplePdf([
      [{ text: 'Cover page with clear readable contract clauses and obligations.', x: 72, y: 720, size: 12 }],
      [], // Simulated scanned image page with no text layer
      [{ text: 'Appendix page with additional readable warranty details.', x: 72, y: 720, size: 12 }],
    ]);

    const res = await extractAndChunkDocument(mixedScanPdf, 'application/pdf');
    expect(res.pageCount).toBe(3);
    expect(res.unreadablePages).toEqual([2]);
    expect(res.chunks.some((c) => c.pageStart === 1)).toBe(true);
    expect(res.chunks.some((c) => c.pageStart === 3)).toBe(true);

    const allScanPdf = buildSimplePdf([[], []]);
    const scanOnly = await extractAndChunkDocument(allScanPdf, 'application/pdf');
    expect(scanOnly.pageCount).toBe(2);
    expect(scanOnly.unreadablePages).toEqual([1, 2]);
    expect(scanOnly.chunks).toEqual([]);
  });

  it('extracts DOCX and Markdown headings and tables cleanly', async () => {
    const docx = buildSimpleDocx([
      { text: 'Service SLA', heading: true },
      { text: 'Uptime guarantee is 99.95% measured monthly.' },
    ]);
    const docxRes = await extractAndChunkDocument(
      docx,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    expect(docxRes.chunks.length).toBe(1);
    expect(docxRes.chunks[0].heading).toBe('Service SLA');
    expect(docxRes.chunks[0].text).toContain('99.95%');

    const md = Buffer.from(
      '# Pricing\n\n## Tiers\n\n| Tier | Price |\n| --- | --- |\n| Starter | $10 |\n| Pro | $49 |\n'
    );
    const mdRes = await extractAndChunkDocument(md, 'text/markdown');
    expect(mdRes.chunks.length).toBe(1);
    expect(mdRes.chunks[0].kind).toBe('table');
    expect(mdRes.chunks[0].heading).toBe('Pricing > Tiers');
    expect(mdRes.chunks[0].text).toContain('| Pro | $49 |');
  });
});
