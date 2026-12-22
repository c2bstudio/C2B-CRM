'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleConnection } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';

type Mine = { account: GoogleConnection | null };

/** Settings › Google Calendar: each person connects their own. Google sends them back here with a code. */
export default function GoogleSettingsPage() {
  const { me } = useSession();
  if (me.role === 'viewer') return <><Heading /><p className="mt-6 text-sm text-muted-foreground">Viewers have no booking pages, so there is no calendar to connect.</p></>;
  return <GoogleSettings key={me.workspace.id} />;
}

function Heading() {
  return (
    <header>
      <h1 className="text-2xl font-semibold">Google Calendar</h1>
      <p className="text-sm text-muted-foreground">Keep your booking pages in step with your own calendar.</p>
    </header>
  );
}

function GoogleSettings() {
  const features = useFeatures();
  const [account, setAccount] = useState<GoogleConnection | null>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const began = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    try { setAccount((await api<Mine>('/v1/google')).account); } catch (err) { setError(errorMessage(err)); }
  }, []);

  useEffect(() => {
    if (began.current) return;
    began.current = true;
    const back = new URLSearchParams(window.location.search);
    const [code, state, refused] = [back.get('code'), back.get('state'), back.get('error')];
    // The code works once: a reload must not send it again.
    if (code || state || refused) window.history.replaceState(null, '', window.location.pathname);
    void (async () => {
      if (!code || !state) {
        await load();
        if (refused) setError('Google was not connected, because access was not allowed.');
        return;
      }
      setBusy(true);
      try {
        setAccount((await api<Mine>('/v1/google/finish', { method: 'POST', body: { code, state } })).account);
      } catch (err) {
        await load();
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    })();
  }, [load]);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api<{ url: string }>('/v1/google/start', { method: 'POST' });
      window.location.assign(url);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  async function disconnect() {
    if (!confirm('Disconnect your calendar? Its busy times no longer close your booking pages, and new meetings are not added to it.')) return;
    setBusy(true);
    setError(null);
    try { await api('/v1/google', { method: 'DELETE' }); setAccount(null); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <div className="grid grid-cols-1 gap-6">
      <Heading />
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{account === undefined && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
      {account === undefined && !error && <p className="text-sm text-muted-foreground">{busy ? 'Connecting…' : 'Loading…'}</p>}
      {features && !features.google && <Alert><AlertTitle>Google is not set up on this server yet. Booking pages work without it, from the meetings booked here.</AlertTitle></Alert>}
      {account?.broken && <Alert variant="destructive"><AlertTitle>Google no longer lets us in, so your booking pages show no times. Connect again, or disconnect to go on without your calendar.</AlertTitle></Alert>}
      {account !== undefined && (features?.google || account) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{account ? 'Your calendar' : 'Connect your calendar'}</CardTitle>
            <CardDescription>{account ? <span className="break-all">{account.email}</span> : 'You choose the account on Google’s own page. Tick both calendar boxes there.'}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <ul className="grid list-disc gap-1 pl-5 text-sm">
              <li>When you are busy in your main calendar, your booking pages do not offer that time. We only read when you are busy, not with what.</li>
              <li>Meetings booked with you are added, moved and removed there, and your visitor gets Google’s invitation.</li>
              <li>If a booking page has nothing under “Where”, the meeting gets a Google Meet link.</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              {features?.google && (!account || account.broken) && <Button disabled={busy} onClick={() => void connect()}>{busy ? 'One moment…' : account ? 'Connect again' : 'Connect Google Calendar'}</Button>}
              {account && <Button variant="outline" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
