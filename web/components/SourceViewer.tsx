'use client';

import type { CitationItem } from '@/lib/api';

interface SourceViewerProps {
  citation: CitationItem | null;
  onClose: () => void;
}

export function SourceViewer({ citation, onClose }: SourceViewerProps) {
  if (!citation) return null;

  const isPdf = citation.document_name.toLowerCase().endsWith('.pdf');
  const fileUrl = `/api/documents/${citation.document_id}/file`;
  const pdfPageUrl = `${fileUrl}#page=${citation.page}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-end bg-slate-900/40"
      role="dialog"
      aria-modal="true"
      aria-label="Citation source viewer"
    >
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-xl">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-900">
              {citation.document_name} (v{citation.version})
            </h2>
            <p className="text-xs text-slate-500">
              {isPdf ? `Page ${citation.page}` : 'Cited passage'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <a
              href={`${fileUrl}?download=1`}
              className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Download original
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200"
            >
              Close
            </button>
          </div>
        </div>

        <div className="border-b border-slate-200 bg-amber-50/70 px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-900">
            Exact cited passage
          </p>
          <pre className="mt-1.5 max-h-44 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-800">
            {citation.quote}
          </pre>
        </div>

        <div className="flex-1 overflow-hidden bg-slate-100">
          {isPdf ? (
            <iframe
              key={pdfPageUrl}
              src={pdfPageUrl}
              title={`${citation.document_name} page ${citation.page}`}
              className="h-full w-full border-0"
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center">
              <p className="max-w-md text-sm text-slate-700">
                Non-PDF documents open with the exact cited passage shown above. You can also download the original file to inspect full formatting.
              </p>
              <a
                href={`${fileUrl}?download=1`}
                className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
              >
                Download {citation.document_name}
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
