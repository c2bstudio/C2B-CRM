'use client';

import { CloudOff } from 'lucide-react';
import { Button } from '@c2b/ui/button';
import { sendWaiting, useWaiting } from '@/lib/offline';
import { useUnloadWarning } from '@/lib/save';

/** Says that changes wait for the connection. "Try now" is for a browser that is wrong about having none. */
export function OfflineBar() {
  const n = useWaiting();
  useUnloadWarning(n > 0);
  return (
    <div role="status" aria-live="polite" className="fixed inset-x-4 bottom-4 z-[60] flex justify-center pointer-events-none">
      {n > 0 && (
        <div className="pointer-events-auto flex max-w-lg flex-wrap items-center gap-3 rounded-lg border bg-card p-3 text-sm shadow-lg">
          <CloudOff aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 basis-52">No connection. {n === 1 ? 'Your change is' : `Your ${n} changes are`} sent when it is back. Keep this page open.</span>
          <Button type="button" size="sm" variant="outline" aria-label="Try sending waiting changes now" onClick={() => void sendWaiting()}>Try now</Button>
        </div>
      )}
    </div>
  );
}
