'use client';

import { useEffect, useState } from 'react';
import { Button } from '@c2b/ui/button';
import { AT_CUSTOM_HOST } from '@/lib/api';
import { OWN_ORIGIN } from '@/lib/host-page';
import { errorMessage, moveSession } from '@/lib/save';
import { useSession } from '@/lib/session';

/** A page at our own address, for what cannot be connected at a customer's domain. It takes along which workspace this is for. */
export const atOurs = (path: string, workspaceId: string) => `${OWN_ORIGIN}${path}?workspace=${workspaceId}`;

/** The workspace someone came here for, while this sign-in stands in another one. */
export function useCameFrom(): string | null {
  const { me } = useSession();
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => { if (!AT_CUSTOM_HOST) setAsked(new URLSearchParams(window.location.search).get('workspace')); }, []);
  return asked && asked !== me.workspace.id ? asked : null;
}

/** Shown instead of the page, so that nothing is connected to the wrong workspace. */
export function CameFrom({ id, path }: { id: string; path: string }) {
  const { me, refresh } = useSession();
  const [error, setError] = useState<string | null>(null);
  const there = me.workspaces.find((w) => w.id === id);
  if (!there) return <p role="alert" className="text-sm">This sign-in cannot open the workspace you came from. Sign out here, sign in with the account you use there, then start again from that workspace.</p>;
  return (
    <div className="grid gap-3">
      <p className="text-sm">You came here for {there.name}, but you are in {me.workspace.name} at this address. Switch first, so that it is connected to the right one.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button className="w-fit" onClick={() => { setError(null); void moveSession(id, path).catch(async (err: unknown) => { setError(errorMessage(err)); await refresh(); }); }}>Switch to {there.name}</Button>
    </div>
  );
}
