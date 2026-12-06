'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { Me } from '@c2b/schemas';
import { api, ApiFailure } from '@/lib/api';

/** Phase 0 home: proves the session round trip. The real dashboard comes in Sprint 1. */
export default function Home() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Me>('/v1/auth/me')
      .then(setMe)
      .catch((err) => {
        if (err instanceof ApiFailure && err.status === 401) router.replace('/sign-in');
        else setError('Could not reach the API. Is it running on port 4000?');
      });
  }, [router]);

  async function signOut() {
    await api('/v1/auth/sign-out', { method: 'POST' });
    router.replace('/sign-in');
  }

  if (error) return <main className="p-8 text-accent-strong">{error}</main>;
  if (!me) return <main className="p-8 text-muted">Loading…</main>;

  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent-strong">{me.workspace.name}</p>
      <h1 className="mt-2 text-3xl font-semibold">Welcome, {me.user.name}</h1>
      <dl className="mt-8 grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
        <dt className="text-muted">Email</dt><dd>{me.user.email}</dd>
        <dt className="text-muted">Role</dt><dd className="capitalize">{me.role}</dd>
        <dt className="text-muted">Workspace</dt><dd>{me.workspace.slug}</dd>
      </dl>
      <button onClick={signOut} className="mt-10 rounded-md border border-hair bg-white px-4 py-2 text-sm">
        Sign out
      </button>
    </main>
  );
}
