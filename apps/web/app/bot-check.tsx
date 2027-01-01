'use client';

import { useEffect, useRef, useState } from 'react';
import { AT_CUSTOM_HOST } from '@/lib/api';
import { OWN_ORIGIN } from '@/lib/host-page';

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
/** Whether this build asks Cloudflare Turnstile if a visitor is a person. */
export const BOT_CHECK = !!SITE_KEY;

interface Turnstile {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string | undefined;
  remove: (id: string) => void;
}
declare global { interface Window { turnstile?: Turnstile } }

let loading: Promise<Turnstile> | null = null;
function load(): Promise<Turnstile> {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile')));
    s.onerror = () => { s.remove(); reject(new Error('turnstile')); };
    document.head.append(s);
  }).catch((err: unknown) => { loading = null; throw err; });
  return loading;
}

/** The usual check is at least 300px wide; the compact one fits a small phone and is 140px high. */
const narrow = (el: HTMLElement | null) => !!el && el.clientWidth < 300;

/** Gives `onToken` a proof that counts once; '' when it runs out. `onFailed` says whether it cannot give one. Mount it anew (a new key) after a failed send. */
export function BotCheck({ onToken, onFailed }: { onToken: (token: string) => void; onFailed?: (failed: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const tell = useRef(onToken);
  const tellFailed = useRef(onFailed);
  useEffect(() => { tell.current = onToken; tellFailed.current = onFailed; });
  const [failed, setFailed] = useState(false);
  const [silent, setSilent] = useState(false);
  useEffect(() => { tellFailed.current?.(failed); }, [failed]);
  useEffect(() => {
    if (!SITE_KEY || AT_CUSTOM_HOST) return;
    let live = true;
    let id: string | undefined;
    let there: Turnstile | undefined;
    tell.current('');
    // A server that does not answer keeps the browser waiting for minutes.
    const late = setTimeout(() => { if (live && !there) setFailed(true); }, 10_000);
    load().then((t) => {
      if (!live || !box.current) return;
      there = t;
      setFailed(false);
      id = t.render(box.current, {
        sitekey: SITE_KEY, theme: 'light', size: narrow(box.current) ? 'compact' : 'flexible', 'response-field': false,
        callback: (token: string) => { if (live) { setFailed(false); tell.current(token); } },
        'expired-callback': () => { if (live) tell.current(''); },
        'error-callback': () => { if (live) { tell.current(''); setFailed(true); } },
      });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; clearTimeout(late); if (id) there?.remove(id); };
  }, []);
  // Set after the first render, which has to match what the server made.
  const [framed, setFramed] = useState<'h-20' | 'h-36'>();
  useEffect(() => {
    if (!SITE_KEY || !AT_CUSTOM_HOST) return;
    setFramed(narrow(box.current) ? 'h-36' : 'h-20');
    tell.current('');
    // A frame that does not load says nothing at all.
    const late = setTimeout(() => { setFailed(true); setSilent(true); }, 15_000);
    const hear = (e: MessageEvent<{ c2bBotCheck?: unknown; c2bBotFailed?: unknown } | null>) => {
      // A page can hold several forms, each with a frame of its own.
      if (e.origin !== OWN_ORIGIN || !frame.current || e.source !== frame.current.contentWindow) return;
      clearTimeout(late);
      setSilent(false); // what goes wrong inside it says so itself
      if (typeof e.data?.c2bBotCheck === 'string') tell.current(e.data.c2bBotCheck);
      if (typeof e.data?.c2bBotFailed === 'boolean') setFailed(e.data.c2bBotFailed);
    };
    window.addEventListener('message', hear);
    return () => { clearTimeout(late); window.removeEventListener('message', hear); };
  }, []);
  if (!SITE_KEY) return null;
  const sorry = <p role="alert" className="text-sm text-destructive">The check that you are a person did not load. Turn off ad blockers for this page, then reload it.</p>;
  if (framed) return <><iframe ref={frame} title="Check that you are a person" src={`${OWN_ORIGIN}/f/bot-check?at=${encodeURIComponent(window.location.origin)}`} className={`${framed} w-full`} />{silent && sorry}</>;
  return (
    <div>
      <div ref={box} />
      {failed && sorry}
    </div>
  );
}
