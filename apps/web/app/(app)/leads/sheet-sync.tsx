'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { SheetConnection, SheetSyncResult } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api, ApiFailure } from '@/lib/api';

/**
 * "Sync sheet" for owners and admins once a Google Sheet is connected. The
 * API also syncs on its own every few minutes; this is for when a lead just
 * came in. Reports what happened through onDone, then the list reloads.
 */
export function SheetSyncButton({ onDone }: { onDone: (note: { ok: boolean; text: string }) => void }) {
  const [conn, setConn] = useState<SheetConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    api<{ connection: SheetConnection | null }>('/v1/sheet-sync')
      .then(({ connection }) => { if (here.current) setConn(connection); })
      .catch(() => undefined);
    return () => { here.current = false; };
  }, []);

  if (!conn) return null;

  async function sync() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api<SheetSyncResult>('/v1/sheet-sync/run', { method: 'POST' });
      const unread = r.failed.length ? ` · ${r.failed.length} could not be read (see Settings › Google Sheet)` : '';
      if (here.current) onDone({ ok: true, text: `Sheet synced: ${r.created} new ${r.created === 1 ? 'lead' : 'leads'}, ${r.pushed} ${r.pushed === 1 ? 'status' : 'statuses'} written back${unread}.` });
    } catch (err) {
      if (here.current) onDone({ ok: false, text: err instanceof ApiFailure ? err.message : 'Could not reach the server' });
    } finally {
      if (here.current) setBusy(false);
    }
  }

  const last = conn.lastSyncAt ? `Last synced ${new Date(conn.lastSyncAt).toLocaleString()}` : 'Not synced yet';
  return (
    <Button variant="outline" onClick={() => void sync()} disabled={busy} title={last}>
      <RefreshCw className={busy ? 'animate-spin' : undefined} /> {busy ? 'Syncing…' : 'Sync sheet'}
    </Button>
  );
}
