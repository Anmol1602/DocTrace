export type ChunkKind = 'text' | 'table';

export interface ExtractedBlock {
  pageStart: number;
  pageEnd: number;
  heading: string;
  kind: ChunkKind;
  text: string;
  /** For table chunks, header lines repeated when splitting oversized tables */
  tableHeaderRows?: string[];
  tableBodyRows?: string[];
}

export interface ExtractionResult {
  pageCount: number;
  unreadablePages: number[];
  blocks: ExtractedBlock[];
}

export interface ChunkRecordInput {
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  heading: string;
  kind: ChunkKind;
  text: string;
}
