'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, type User } from '@/lib/api';
import { AppNav } from '@/components/AppNav';
import { ChatWorkspace } from '@/components/ChatWorkspace';

export default function ChatPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);

  useEffect(() => {
    api
      .getMe()
      .then((res) => setUser(res.user))
      .catch(() => router.replace('/login'));
  }, [router]);

  if (!user) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6 text-sm text-slate-500">
        Checking session...
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <AppNav user={user} />
      <ChatWorkspace />
    </div>
  );
}
