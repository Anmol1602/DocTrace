import path from 'node:path';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

export type DocKind = 'pdf' | 'docx' | 'txt' | 'md';

export interface ValidatedFile {
  kind: DocKind;
  ext: string;
  mime: string;
  pageCount: number;
}

export class UploadValidationError extends Error {
  public readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const BINARY_MAGIC_PREFIXES: Buffer[] = [
  Buffer.from([0x4d, 0x5a]), // PE / EXE / DLL ("MZ")
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP
  Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]), // %PDF-
  Buffer.from([0x89, 0x50, 0x4e, 0x47]), // PNG
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
  Buffer.from([0x47, 0x49, 0x46, 0x38]), // GIF
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Mach-O / Java class
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64-bit
];

export function sanitizeOriginalFilename(rawName: string): string {
  const leaf = (rawName || 'document').split(/[\\/]/).pop() ?? 'document';
  const cleaned = leaf
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  return cleaned.slice(0, 200) || 'document';
}

export async function validateUploadedBuffer(
  buffer: Buffer,
  originalName: string,
  maxPdfPages: number
): Promise<ValidatedFile> {
  if (!buffer || buffer.length === 0) {
    throw new UploadValidationError('Uploaded file is empty.');
  }

  const ext = path.extname(originalName).toLowerCase();
  if (ext !== '.pdf' && ext !== '.docx' && ext !== '.txt' && ext !== '.md') {
    throw new UploadValidationError('Unsupported file type. Only PDF, DOCX, TXT, and MD files are allowed.');
  }

  if (ext === '.pdf') {
    if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new UploadValidationError('Invalid PDF file: magic bytes do not match %PDF-.');
    }

    let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
    try {
      const loadingTask = pdfjsLib.getDocument({
        data: new Uint8Array(buffer),
        verbosity: 0,
        disableFontFace: true,
        useSystemFonts: false,
      });
      pdfDoc = await loadingTask.promise;
      const pageCount = pdfDoc.numPages;
      if (pageCount < 1) {
        throw new UploadValidationError('PDF contains no pages.');
      }
      if (pageCount > maxPdfPages) {
        throw new UploadValidationError(
          `PDF exceeds maximum page limit (${pageCount} pages; max ${maxPdfPages}).`
        );
      }
      return {
        kind: 'pdf',
        ext: '.pdf',
        mime: 'application/pdf',
        pageCount,
      };
    } catch (err) {
      if (err instanceof UploadValidationError) throw err;
      throw new UploadValidationError('Invalid or corrupted PDF file.');
    } finally {
      if (pdfDoc) {
        await pdfDoc.destroy().catch(() => {});
      }
    }
  }

  if (ext === '.docx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    if (!isZip) {
      throw new UploadValidationError('Invalid DOCX file: magic bytes do not match a DOCX archive.');
    }
    const hasWordXml = buffer.includes(Buffer.from('word/document.xml', 'ascii'));
    if (!hasWordXml) {
      throw new UploadValidationError('Invalid DOCX file: missing word/document.xml.');
    }
    try {
      await mammoth.extractRawText({ buffer });
    } catch {
      throw new UploadValidationError('Invalid or corrupted DOCX file.');
    }
    return {
      kind: 'docx',
      ext: '.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      pageCount: 1,
    };
  }

  // .txt or .md
  for (const prefix of BINARY_MAGIC_PREFIXES) {
    if (buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix)) {
      throw new UploadValidationError('Invalid text file: binary content detected.');
    }
  }
  if (buffer.includes(0x00)) {
    throw new UploadValidationError('Invalid text file: binary NUL bytes detected.');
  }

  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new UploadValidationError('Invalid text file: file must be valid UTF-8.');
  }

  return {
    kind: ext === '.md' ? 'md' : 'txt',
    ext,
    mime: ext === '.md' ? 'text/markdown' : 'text/plain',
    pageCount: 1,
  };
}
