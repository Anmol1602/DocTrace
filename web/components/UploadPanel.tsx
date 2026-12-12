'use client';

import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { ApiError, uploadWithProgress, type DocumentItem } from '@/lib/api';

interface UploadPanelProps {
  onUploaded: (doc: DocumentItem) => void;
}

interface SameNameConflict {
  file: File;
  existing: DocumentItem;
}

export function UploadPanel({ onUploaded }: UploadPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SameNameConflict | null>(null);

  async function startUpload(file: File, url = '/api/documents') {
    setError(null);
    setInfo(null);
    setConflict(null);
    setProgress(0);
    try {
      const res = await uploadWithProgress(url, file, setProgress);
      onUploaded(res.document);
      const message = `Uploaded "${res.document.name}" (v${res.document.version}). Indexing in background...`;
      setInfo(message);
      // Clear this banner after a while so it does not linger once indexing is done.
      setTimeout(() => setInfo((current) => (current === message ? null : current)), 8000);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.payload) {
        const reason = err.payload.reason;
        const existing = err.payload.document as DocumentItem | undefined;
        if (reason === 'same_name' && existing) {
          setConflict({ file, existing });
          return;
        }
        if (reason === 'duplicate_hash' && existing) {
          setInfo(
            `This exact file is already uploaded as "${existing.name}" (v${existing.version}, ${existing.status}).`
          );
          return;
        }
      }
      setError(err instanceof ApiError ? err.message : 'Upload failed.');
    } finally {
      setProgress(null);
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    }
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      void startUpload(file);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void startUpload(file);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`flex flex-col items-center justify-center rounded-lg border-2 border-dashed px-4 py-8 text-center transition ${
          dragging ? 'border-indigo-500 bg-indigo-50/50' : 'border-slate-300 bg-slate-50/50'
        }`}
      >
        <p className="text-sm font-medium text-slate-800">
          Upload a PDF, DOCX, TXT, or MD document
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Max 25 MB and 300 pages. Files are stored on this server and visible only to you.
          Relevant passages are sent to Google&apos;s Gemini API to generate answers.
        </p>

        <input
          ref={inputRef}
          type="file"
          accept=".pdf,.docx,.txt,.md"
          onChange={handleFileChange}
          className="hidden"
          id="doc-upload-input"
        />
        <label
          htmlFor="doc-upload-input"
          className="mt-4 cursor-pointer rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
        >
          Choose file
        </label>
      </div>

      {progress !== null && (
        <div className="mt-4">
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span>Uploading...</span>
            <span>{progress}%</span>
          </div>
          <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div
              className="h-full bg-indigo-600 transition-all"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      {conflict && (
        <div
          role="dialog"
          className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
        >
          <p className="font-medium">
            Is this a new version of &ldquo;{conflict.existing.name}&rdquo;?
          </p>
          <p className="mt-1 text-xs text-amber-800">
            An active file with this name already exists (v{conflict.existing.version}). Replacing keeps v{conflict.existing.version} searchable until the new version finishes indexing.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() =>
                void startUpload(conflict.file, `/api/documents/${conflict.existing.id}/replace`)
              }
              className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
            >
              Upload as new version (v{conflict.existing.version + 1})
            </button>
            <button
              type="button"
              onClick={() => void startUpload(conflict.file, '/api/documents?forceNew=true')}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Keep as separate document
            </button>
            <button
              type="button"
              onClick={() => setConflict(null)}
              className="rounded-md px-2.5 py-1.5 text-xs text-slate-600 hover:bg-amber-100"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      {info && (
        <div className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          {info}
        </div>
      )}
    </section>
  );
}
