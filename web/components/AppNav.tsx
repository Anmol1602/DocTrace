'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { api, type User } from '@/lib/api';

export function AppNav({ user }: { user: User }) {
  const pathname = usePathname();
  const router = useRouter();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function handleLogout() {
    await api.logout();
    router.push('/login');
  }

  async function handleDeleteAccount() {
    setDeleting(true);
    try {
      await api.deleteAccount();
      router.push('/signup');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex items-center gap-4 sm:gap-6">
          <Link href="/chat" className="text-base font-semibold text-slate-900">
            DocTrace
          </Link>
          <nav className="flex items-center gap-1 text-sm">
            <Link
              href="/chat"
              className={`rounded-md px-3 py-1.5 font-medium ${
                pathname === '/chat'
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              Chat
            </Link>
            <Link
              href="/documents"
              className={`rounded-md px-3 py-1.5 font-medium ${
                pathname === '/documents'
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              Documents
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-2 sm:gap-3">
          <span className="hidden text-xs text-slate-600 md:inline">{user.email}</span>
          {confirmDelete ? (
            <div className="flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-2 py-1 text-xs">
              <span className="text-red-800">Delete account?</span>
              <button
                type="button"
                disabled={deleting}
                onClick={handleDeleteAccount}
                className="rounded bg-red-600 px-2 py-0.5 font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? '...' : 'Confirm'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded px-1.5 py-0.5 text-slate-600 hover:bg-white"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="rounded-md px-2 py-1.5 text-xs font-medium text-slate-500 hover:bg-red-50 hover:text-red-700"
            >
              Delete account
            </button>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  );
}
