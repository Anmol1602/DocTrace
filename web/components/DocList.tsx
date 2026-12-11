'use client';

import { useRef, useState } from 'react';
import { ApiError, api, uploadWithProgress, type DocumentItem } from '@/lib/api';

interface DocListProps {
  documents: DocumentItem[];
  onChanged: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPageRanges(pages: number[]): string {
  if (pages.length === 0) return '';
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = sorted[i];
      end = sorted[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(', ');
}

function statusBadge(status: DocumentItem['status']) {
  switch (status) {
    case 'ready':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'processing':
      return 'bg-indigo-50 text-indigo-700 border-indigo-200 animate-pulse';
    case 'failed':
      return 'bg-red-50 text-red-700 border-red-200';
    case 'archived':
      return 'bg-slate-100 text-slate-600 border-slate-200';
  }
}

export function DocList({ documents, onChanged }: DocListProps) {
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const [replaceTargetId, setReplaceTargetId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(true);

  const activeDocs = documents.filter((d) => d.status !== 'archived');
  const archivedDocs = documents.filter((d) => d.status === 'archived');
  const familyCounts = new Map<string, number>();
  for (const d of documents) {
    familyCounts.set(d.family_id, (familyCounts.get(d.family_id) ?? 0) + 1);
  }

  async function handleRetry(doc: DocumentItem) {
    setActionError(null);
    setBusyId(doc.id);
    try {
      await api.retryDocument(doc.id);
      onChanged();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Failed to retry document.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(doc: DocumentItem, allVersions = false) {
    setActionError(null);
    setBusyId(doc.id);
    try {
      await api.deleteDocument(doc.id, allVersions);
      onChanged();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Failed to delete document.');
    } finally {
      setBusyId(null);
    }
  }

  function triggerReplace(docId: number) {
    setReplaceTargetId(docId);
    replaceInputRef.current?.click();
  }

  async function handleReplaceFile(file: File | undefined) {
    if (!file || replaceTargetId === null) return;
    setActionError(null);
    setBusyId(replaceTargetId);
    try {
      await uploadWithProgress(`/api/documents/${replaceTargetId}/replace`, file, () => {});
      onChanged();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Failed to upload replacement.');
    } finally {
      setBusyId(null);
      setReplaceTargetId(null);
      if (replaceInputRef.current) replaceInputRef.current.value = '';
    }
  }

  const renderCard = (doc: DocumentItem) => (
    <div
      key={doc.id}
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-slate-900">{doc.name}</h3>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">
              v{doc.version}
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 text-xs font-medium capitalize ${statusBadge(
                doc.status
              )}`}
            >
              {doc.status}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            {formatBytes(doc.size_bytes)} · {doc.page_count} {doc.page_count === 1 ? 'page' : 'pages'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {doc.status === 'failed' && (
            <button
              type="button"
              disabled={busyId === doc.id}
              onClick={() => void handleRetry(doc)}
              className="rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
            >
              {busyId === doc.id ? 'Working...' : 'Retry'}
            </button>
          )}
          {doc.status !== 'archived' && (
            <button
              type="button"
              disabled={busyId === doc.id}
              onClick={() => triggerReplace(doc.id)}
              className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              New version
            </button>
          )}
          <a
            href={`/api/documents/${doc.id}/file?download=1`}
            className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Download
          </a>
          <button
            type="button"
            disabled={busyId === doc.id}
            onClick={() => void handleDelete(doc, false)}
            className="rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
          >
            {busyId === doc.id ? 'Working...' : 'Delete'}
          </button>
          {(familyCounts.get(doc.family_id) ?? 0) > 1 && (
            <button
              type="button"
              disabled={busyId === doc.id}
              onClick={() => void handleDelete(doc, true)}
              className="rounded-md border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-100 disabled:opacity-50"
            >
              Delete all versions
            </button>
          )}
        </div>
      </div>

      {doc.summary && (
        <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-700">
          {doc.summary}
        </p>
      )}

      {doc.unreadable_pages.length > 0 && (
        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Unreadable pages (no extractable text): pages {formatPageRanges(doc.unreadable_pages)}
        </div>
      )}

      {doc.status === 'failed' && doc.error && (
        <div className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
          Indexing error: {doc.error}
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-6">
      <input
        ref={replaceInputRef}
        type="file"
        accept=".pdf,.docx,.txt,.md"
        className="hidden"
        onChange={(e) => void handleReplaceFile(e.target.files?.[0])}
      />

      {actionError && (
        <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
          {actionError}
        </div>
      )}

      <section>
        <h2 className="text-sm font-semibold text-slate-800">
          Library ({activeDocs.length})
        </h2>
        {activeDocs.length === 0 ? (
          <p className="mt-2 rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
            No documents uploaded yet. Upload a PDF, DOCX, TXT, or MD file above to get started.
          </p>
        ) : (
          <div className="mt-3 space-y-3">{activeDocs.map(renderCard)}</div>
        )}
      </section>

      {archivedDocs.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="text-xs font-semibold uppercase tracking-wide text-slate-500 hover:text-slate-700"
          >
            {showArchived ? 'Hide' : 'Show'} archived versions ({archivedDocs.length})
          </button>
          {showArchived && (
            <div className="mt-2 space-y-3 opacity-85">{archivedDocs.map(renderCard)}</div>
          )}
        </section>
      )}
    </div>
  );
}
