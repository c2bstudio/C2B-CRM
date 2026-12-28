import { useCallback, useEffect, useRef, useState } from 'react';
import type { Consents } from '@c2b/schemas';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';

/**
 * What this person said about messages on one channel, for the number that is on the screen.
 * `check` answers what the panel needs to know of the channel, or null when it is not set up.
 */
export function useConsents<T>(channel: 'whatsapp' | 'sms', entity: 'contact' | 'lead', recordId: string, phone: string | null, check: () => Promise<T | null>) {
  const [got, setGot] = useState<{ consents: Consents; channel: T } | null>(null);
  /** Could not be read, which is not the same as not being set up. */
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const missed = useRef(false);
  const gen = useRef(0);
  const url = `/v1/consents/${entity}/${recordId}`;
  const load = useCallback(async () => {
    // Its answer is newer than what we would read now. Once it is there we look, as the number may be another one.
    if (writing.current) { missed.current = true; return; }
    const g = ++gen.current;
    try {
      const on = await check();
      const consents = on === null ? null : await api<Consents>(url);
      if (g !== gen.current) return;
      setGot(consents && { consents, channel: on! });
      setFailed(null);
    } catch (err) {
      if (g === gen.current) setFailed(errorMessage(err));
    }
  }, [check, url]);
  useEffect(() => {
    setGot(null);
    setFailed(null);
    setError(null);
    if (phone) void load();
    return () => { gen.current++; };
  }, [load, phone]);
  async function note(state: 'in' | 'out') {
    if (!got) return;
    const g = ++gen.current; // what is being read now is older than this
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      const consents = await api<Consents>(url, { method: 'PUT', body: { channel, state, seen: got.consents[channel]?.revision, phone } });
      if (g === gen.current) { setGot({ ...got, consents }); setFailed(null); }
    } catch (err) {
      writing.current = false;
      if (g === gen.current) { setError(errorMessage(err)); await load(); } // they may have said something since
    } finally {
      writing.current = false;
      setBusy(false);
      if (missed.current) { missed.current = false; void load(); }
    }
  }
  /** Someone changed the number since this page was opened: nothing is noted or sent until it is on the screen. */
  const moved = got !== null && got.consents.phone !== phone;
  return { consents: got?.consents ?? null, channel: got?.channel ?? null, moved, failed, error, busy, reload: load, note };
}
export const MOVED = 'Their number has changed since you opened this page. Reload the page to see it.';
