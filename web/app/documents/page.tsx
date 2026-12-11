'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, type DocumentItem, type User } from '@/lib/api';
import { AppNav } from '@/components/AppNav';
import { UploadPanel } from '@/components/UploadPanel';
import { DocList } from '@/components/DocList';

export default function DocumentsPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [loading, setLoading] = useState(true);

  const loadDocs = useCallback(async () => {
    const res = await api.listDocuments();
    setDocuments(res.documents);
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getMe()
      .then(async (res) => {
        if (!active) return;
        setUser(res.user);
        await loadDocs();
      })
      .catch(() => {
        if (active) router.replace('/login');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [router, loadDocs]);

  // Poll while any document is still processing
  useEffect(() => {
    const hasProcessing = documents.some((d) => d.status === 'processing');
    if (!hasProcessing) return;
    const timer = setInterval(() => {
      void loadDocs();
    }, 1500);
    return () => clearInterval(timer);
  }, [documents, loadDocs]);

  if (loading || !user) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6 text-sm text-slate-500">
        Loading documents...
      </main>
    );
  }

  const readyCount = documents.filter((d) => d.status === 'ready').length;

  return (
    <div className="min-h-screen bg-slate-50">
      <AppNav user={user} />
      <main className="mx-auto max-w-4xl space-y-6 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Your Documents</h1>
            <p className="mt-1 text-xs text-slate-600">
              Only the latest ready version of each document is searched.
            </p>
          </div>
          {readyCount > 0 && (
            <Link
              href="/chat"
              className="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800"
            >
              Ask a question ({readyCount} ready)
            </Link>
          )}
        </div>

        <UploadPanel
          onUploaded={() => {
            void loadDocs();
          }}
        />

        <DocList
          documents={documents}
          onChanged={() => {
            void loadDocs();
          }}
        />
      </main>
    </div>
  );
}
