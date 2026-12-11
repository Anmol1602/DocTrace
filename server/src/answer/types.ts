export interface AnswerStatement {
  text: string;
  passage_ids: number[];
}

export interface RawStructuredAnswer {
  answerable: boolean;
  statements: AnswerStatement[];
}

export interface VerifiedCitation {
  chunk_id: number;
  document_id: number;
  document_name: string;
  version: number;
  page: number;
  quote: string;
  deleted?: boolean;
}

export interface VerifiedAnswerResult {
  content: string;
  citations: VerifiedCitation[];
  refused: boolean;
  reducedChecking?: boolean;
}

export const REFUSAL_MESSAGE = "I couldn't find this in your documents.";
