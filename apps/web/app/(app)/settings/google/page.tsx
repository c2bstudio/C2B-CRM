'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleConnection, UpdateGoogleInput } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api, AT_CUSTOM_HOST } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { atOurs, CameFrom, useCameFrom } from '../came-from';

type Mine = { account: GoogleConnection | null };

/** Settings › Google account: each person connects their own. Google sends them back here with a code. */
export default function GoogleSettingsPage() {
  const { me } = useSession();
  if (me.role === 'viewer') return <><Heading /><p className="mt-6 text-sm text-muted-foreground">Viewers have no booking pages and cannot answer mail, so there is nothing to connect.</p></>;
  return <GoogleSettings key={me.workspace.id} />;
}

function Heading() {
  return (
    <header>
      <h1 className="text-2xl font-semibold">Google account</h1>
      <p className="text-sm text-muted-foreground">Your own calendar for your booking pages, and your own Gmail in the inbox.</p>
    </header>
  );
}

function GoogleSettings() {
  const features = useFeatures();
  const { me } = useSession();
  const cameFrom = useCameFrom();
  const [account, setAccount] = useState<GoogleConnection | null>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [want, setWant] = useState({ calendar: true, mail: false });
  const began = useRef(false);

  /** Goes up with each question and each change, so an older answer never replaces a newer one. */
  const gen = useRef(0);
  const load = useCallback(async (quiet = false) => {
    const g = ++gen.current;
    if (!quiet) setError(null);
    try {
      const { account: now } = await api<Mine>('/v1/google');
      if (g === gen.current) setAccount(now);
    } catch (err) {
      if (g === gen.current && !quiet) setError(errorMessage(err));
    }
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

  // The first reading takes a while, and Google can end a connection while this page is open.
  const known = account !== undefined;
  const reading = Boolean(account?.mail && !account.broken && account.reading);
  useEffect(() => {
    if (busy || !known) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    // The next look starts after the last answer.
    const look = () => { timer = setTimeout(() => void load(true).then(() => { if (live) look(); }), 10_000); };
    if (reading) look();
    const back = () => { if (document.visibilityState === 'visible') void load(true); };
    document.addEventListener('visibilitychange', back);
    return () => { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', back); };
  }, [reading, busy, known, load]);

  async function connect(uses: { calendar: boolean; mail: boolean }) {
    // Google's answer opens the account, so it only ever comes to our own address, never to a customer's domain.
    if (AT_CUSTOM_HOST) return window.location.assign(atOurs('/settings/google', me.workspace.id));
    setBusy(true);
    setError(null);
    try {
      const { url } = await api<{ url: string }>('/v1/google/start', { method: 'POST', body: uses });
      window.location.assign(url);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  async function change(ask: string | null, work: () => Promise<GoogleConnection | null>) {
    if (ask && !confirm(ask)) return;
    gen.current++;
    setBusy(true);
    setError(null);
    try { setAccount(await work()); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const update = (body: UpdateGoogleInput, ask: string | null = null) => change(ask, async () => (await api<Mine>('/v1/google', { method: 'PATCH', body })).account);
  const disconnect = () => change('Disconnect Google? Your calendar no longer closes your booking pages, and new mail stops coming in. Meetings that are still on stay in your calendar, but later changes do not reach it. An email that is being sent this very moment may still go. Mail already in the inbox stays, and we delete our key to your account here. To take back what you allowed at Google, for every workspace, go to myaccount.google.com/connections.', async () => { await api('/v1/google', { method: 'DELETE' }); return null; });
  const off = busy || !features?.google;

  if (cameFrom) return <div className="grid grid-cols-1 gap-6"><Heading /><CameFrom id={cameFrom} path="/settings/google" /></div>;
  return (
    <div className="grid grid-cols-1 gap-6">
      <Heading />
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{account === undefined && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
      {account === undefined && !error && <p className="text-sm text-muted-foreground">{busy ? 'Connecting…' : 'Loading…'}</p>}
      {features && !features.google && <Alert><AlertTitle>Google is not set up on this server yet. Booking pages work without it, from the meetings booked here.</AlertTitle></Alert>}
      {AT_CUSTOM_HOST && features?.google && <p className="text-sm">Google accounts are connected at our main address. Connecting takes you there: sign in, connect, then go on here.</p>}
      {account?.broken && <Alert variant="destructive"><AlertTitle>Google no longer lets us in, so your calendar and mail are not in step. Connect again, or disconnect to go on without them.</AlertTitle></Alert>}

      {account === null && features?.google && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connect your Google account</CardTitle>
            <CardDescription>You choose the account on Google’s own page. Tick every box there.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={want.calendar} disabled={busy} onChange={(e) => setWant({ ...want, calendar: e.target.checked })} />
              <span><span className="font-medium">Calendar</span><br /><span className="text-muted-foreground">Your booking pages do not offer times when you are busy, and meetings go into your calendar.</span></span></label>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={want.mail} disabled={busy} onChange={(e) => setWant({ ...want, mail: e.target.checked })} />
              <span><span className="font-medium">Gmail</span><br /><span className="text-muted-foreground">Mail with your contacts and leads comes into the inbox. <strong>Everyone in this workspace can read it there.</strong></span></span></label>
            <Button className="w-fit" disabled={off || !(want.calendar || want.mail)} onClick={() => void connect(want)}>{busy ? 'One moment…' : 'Connect Google'}</Button>
          </CardContent>
        </Card>
      )}

      {account && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Connected</CardTitle>
              <CardDescription className="break-all">{account.email}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              <Button variant={account.broken ? 'default' : 'outline'} disabled={off} onClick={() => void connect({ calendar: account.calendar, mail: account.mail })}>{account.broken ? 'Connect again' : 'Use another account'}</Button>
              <Button variant="outline" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Calendar</CardTitle></CardHeader>
            <CardContent className="grid gap-4">
              <ul className="grid list-disc gap-1 pl-5 text-sm">
                <li>When you are busy in your main calendar, your booking pages do not offer that time. We only read when you are busy, not with what.</li>
                <li>Meetings booked with you are added, moved and removed there, and your visitor gets Google’s invitation.</li>
                <li>If you connect another account, your coming meetings move to its calendar and leave this one.</li>
                <li>If a booking page has nothing under “Where”, the meeting gets a Google Meet link.</li>
              </ul>
              {!account.calendar ? <Button className="w-fit" disabled={off} onClick={() => void connect({ calendar: true, mail: account.mail })}>Turn on</Button>
                : account.mail && <Button className="w-fit" variant="outline" disabled={busy} onClick={() => void update({ calendar: false }, 'Turn the calendar off? Its busy times no longer close your booking pages.')}>Turn off</Button>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Gmail in the inbox</CardTitle>
              {account.mail && !account.broken && <CardDescription>{account.reading ? 'Bringing in your recent mail…' : `Last looked ${new Date(account.mailAt!).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`}</CardDescription>}
            </CardHeader>
            <CardContent className="grid gap-4">
              <ul className="grid list-disc gap-1 pl-5 text-sm">
                <li>Everyone in this workspace can read the mail that comes in. Only you can answer it, and answers go out from your own address.</li>
                <li>Nothing in your mailbox is changed or deleted.</li>
              </ul>
              {account.mail ? (
                <>
                  <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={account.mailAll} disabled={busy}
                    onChange={(e) => void update({ mailAll: e.target.checked }, e.target.checked ? 'Bring in mail with anyone? Everyone in this workspace can then read all of it, private mail too.' : null)} />
                    <span><span className="font-medium">Bring in mail with anyone</span><br /><span className="text-muted-foreground">Otherwise only mail with people who are contacts or leads here, and what people you wrote to from the inbox write back.</span></span></label>
                  {account.calendar && <Button className="w-fit" variant="outline" disabled={busy} onClick={() => void update({ mail: false }, 'Turn Gmail off? New mail stops coming in. What is in the inbox stays.')}>Turn off</Button>}
                </>
              ) : <Button className="w-fit" disabled={off} onClick={() => void connect({ calendar: account.calendar, mail: true })}>Turn on</Button>}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
