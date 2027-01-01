'use client';

import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Me } from '@c2b/schemas';
import { api, ApiFailure, setShownPerson, setShownWorkspace } from './api';
import { noteShown, noteSignedIn } from './signed-in';

interface SessionValue { me: Me; refresh: () => Promise<void> }
const SessionContext = createContext<SessionValue | null>(null);

/** Loads /me once for every signed-in page; sends signed-out visitors to sign-in. */
export function SessionProvider({ waiting, children }: { waiting: React.ReactNode; children: (me: Me) => React.ReactNode }) {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api<Me>('/v1/auth/me');
      setShownWorkspace(next.workspace.id);
      setShownPerson(next.user.id);
      noteSignedIn(true);
      noteShown({ workspaceId: next.workspace.id, userId: next.user.id });
      setMe(next);
      setError(null);
    } catch (err) {
      // Back to this page after signing in; the sign-in page accepts same-site paths only.
      if (err instanceof ApiFailure && err.status === 401) {
        noteSignedIn(false);
        // Of the rest of the address only the workspace someone came for goes along: other things in it can be secret.
        const asked = new URLSearchParams(window.location.search).get('workspace');
        router.replace(`/sign-in?next=${encodeURIComponent(window.location.pathname + (asked ? `?${new URLSearchParams({ workspace: asked })}` : ''))}`);
      } else setError('Could not reach the API. Is it running?');
    }
  }, [router]);

  useEffect(() => { void refresh(); }, [refresh]);

  if (!me) return error ? <main className="p-8 text-muted-foreground" role="alert">{error}</main> : waiting;
  // Once loaded, a failed refresh never unmounts the page: it would throw away
  // state that cannot be shown again, such as new recovery codes.
  return (
    <SessionContext.Provider value={{ me, refresh }}>
      {error && <p role="alert" className="bg-destructive/10 px-4 py-2 text-sm text-destructive">{error}</p>}
      {children(me)}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside SessionProvider');
  return value;
}
