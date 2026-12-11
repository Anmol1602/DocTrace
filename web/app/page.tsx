'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';

export default function HomePage() {
  const router = useRouter();

  useEffect(() => {
    api
      .getMe()
      .then(() => router.replace('/chat'))
      .catch(() => router.replace('/login'));
  }, [router]);

  return (
    <main className="flex min-h-screen items-center justify-center p-6 text-sm text-slate-500">
      Loading...
    </main>
  );
}
