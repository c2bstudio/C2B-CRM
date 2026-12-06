'use client';

import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Me } from '@c2b/schemas';
import { api, ApiFailure } from './api';

interface SessionValue { me: Me; refresh: () => Promise<void> }
const SessionContext = createContext<SessionValue | null>(null);

/** Loads /me once for every signed-in page; sends signed-out visitors to sign-in. */
export function SessionProvider({ children }: { children: (me: Me) => React.ReactNode }) {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setMe(await api<Me>('/v1/auth/me'));
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) router.replace('/sign-in');
      else setError('Could not reach the API. Is it running?');
    }
  }, [router]);

  useEffect(() => { void refresh(); }, [refresh]);

  if (error) return <main className="p-8 text-destructive">{error}</main>;
  if (!me) return <main className="p-8 text-muted-foreground">Loading…</main>;
  return <SessionContext.Provider value={{ me, refresh }}>{children(me)}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside SessionProvider');
  return value;
}
