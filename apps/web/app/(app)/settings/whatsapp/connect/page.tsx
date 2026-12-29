'use client';

import { useEffect, useRef, useState } from 'react';
import type { WhatsappSettings } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api, AT_CUSTOM_HOST } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { atOurs, CameFrom, useCameFrom } from '../../came-from';

interface FacebookSdk {
  init(options: { appId: string; version: string; xfbml: boolean }): void;
  login(done: (answer: { authResponse?: { code?: string } | null }) => void, options: object): void;
}
declare global { interface Window { FB?: FacebookSdk } }

/**
 * Meta's own sign-up window, on a page of its own: it is the only one whose policy lets Meta's
 * script in (next.config.ts), so it must be opened and left with a full page load:
 * otherwise that script would stay on the pages that follow.
 */
export default function ConnectWhatsappPage() {
  const { me } = useSession();
  const cameFrom = useCameFrom();
  const [signUp, setSignUp] = useState<WhatsappSettings['signUp']>();
  const [had, setHad] = useState<WhatsappSettings['account']>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState<'window' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chosen = useRef<{ wabaId: string; numberId: string } | null>(null);
  const may = (me.role === 'owner' || me.role === 'admin');

  useEffect(() => {
    if (!may || AT_CUSTOM_HOST) return;
    let live = true;
    let loaded = false;
    const here = window.location.pathname;
    const hear = (e: MessageEvent) => {
      if (e.origin !== 'https://www.facebook.com' && e.origin !== 'https://web.facebook.com') return;
      try {
        const said = JSON.parse(String(e.data)) as { type?: string; data?: { phone_number_id?: string; waba_id?: string } };
        if (said.type === 'WA_EMBEDDED_SIGNUP' && said.data?.phone_number_id && said.data.waba_id) chosen.current = { wabaId: said.data.waba_id, numberId: said.data.phone_number_id };
      } catch { /* the window sends other things too */ }
    };
    window.addEventListener('message', hear);
    void (async () => {
      try {
        const s = await api<WhatsappSettings>('/v1/whatsapp');
        if (!live) return;
        setSignUp(s.signUp);
        setHad(s.account);
        if (!s.signUp) return;
        const script = document.createElement('script');
        script.src = 'https://connect.facebook.net/en_US/sdk.js';
        script.crossOrigin = 'anonymous';
        script.onload = () => { if (live) { window.FB!.init({ appId: s.signUp!.appId, version: 'v27.0', xfbml: false }); setReady(true); } };
        script.onerror = () => { if (live) setError('Meta’s window could not be loaded. A blocker in your browser may stop it. Turn it off for this page, and reload.'); };
        document.head.append(script);
        loaded = true;
      } catch (err) {
        if (live) setError(errorMessage(err));
      }
    })();
    return () => { live = false; window.removeEventListener('message', hear); if (loaded && window.location.pathname !== here) window.location.reload(); };
  }, [may]);

  async function finish(code: string | undefined) {
    if (!code || !chosen.current) {
      setBusy(null);
      setError(code ? 'Meta did not say which number you picked. Start again, and go through to the end.' : 'The number was not connected, because the window was closed.');
      return;
    }
    setBusy('saving');
    try {
      await api<WhatsappSettings>('/v1/whatsapp', { method: 'POST', body: { code, ...chosen.current, replaces: had?.numberId ?? null } });
      window.location.replace('/settings/whatsapp');
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
    }
  }
  function start() {
    setError(null);
    setBusy('window');
    chosen.current = null;
    window.FB!.login((answer) => void finish(answer.authResponse?.code), { config_id: signUp!.configId, response_type: 'code', override_default_response_type: true, extras: { setup: {} } });
  }

  if (cameFrom) return <CameFrom id={cameFrom} path="/settings/whatsapp/connect" />;
  if (!may) return <p className="text-sm text-muted-foreground">Only owners and admins can connect a number.</p>;
  // Meta opens its window only for websites on its list, and that has ours.
  if (AT_CUSTOM_HOST) return <p className="text-sm">Meta&apos;s window opens only at our main address. <a className="underline underline-offset-4" href={atOurs('/settings/whatsapp/connect', me.workspace.id)}>Sign in there</a> to connect the number, then go on here.</p>;

  return (
    <div className="grid max-w-prose grid-cols-1 gap-4">
      <h1 className="text-2xl font-semibold">Connect WhatsApp</h1>
      <p className="text-sm text-muted-foreground">Meta opens a window. Sign in with the Facebook account of your business, pick or make a WhatsApp business account, and confirm your number with the code Meta sends.</p>
      <ul className="grid list-disc gap-1 pl-5 text-sm">
        <li>A number that is in use in the WhatsApp app must be removed there first.</li>
        {had && <li>If you pick another number, it takes the place of {had.phone} here.</li>}
        <li>Meta charges you for messages directly, so add a payment method at Meta.</li>
      </ul>
      {signUp === null && <p className="text-sm">WhatsApp is not set up on this server yet.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!ready || busy !== null} onClick={start}>{busy === 'saving' ? 'Connecting…' : busy === 'window' ? 'Go on in Meta’s window…' : 'Open Meta’s window'}</Button>
        <Button variant="outline" disabled={busy === 'saving'} onClick={() => window.location.assign('/settings/whatsapp')}>Back</Button>
      </div>
    </div>
  );
}
