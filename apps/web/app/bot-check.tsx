'use client';

import { useEffect, useRef, useState } from 'react';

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

/** Gives `onToken` a proof that counts once; '' when it runs out. `onFailed` says whether it cannot give one. Mount it anew (a new key) after a failed send. */
export function BotCheck({ onToken, onFailed }: { onToken: (token: string) => void; onFailed?: (failed: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const tell = useRef(onToken);
  const tellFailed = useRef(onFailed);
  useEffect(() => { tell.current = onToken; tellFailed.current = onFailed; });
  const [failed, setFailed] = useState(false);
  useEffect(() => { tellFailed.current?.(failed); }, [failed]);
  useEffect(() => {
    if (!SITE_KEY) return;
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
        sitekey: SITE_KEY, theme: 'light', size: 'flexible', 'response-field': false,
        callback: (token: string) => { if (live) { setFailed(false); tell.current(token); } },
        'expired-callback': () => { if (live) tell.current(''); },
        'error-callback': () => { if (live) { tell.current(''); setFailed(true); } },
      });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; clearTimeout(late); if (id) there?.remove(id); };
  }, []);
  if (!SITE_KEY) return null;
  return (
    <div>
      <div ref={box} />
      {failed && <p role="alert" className="text-sm text-destructive">The check that you are a person did not load. Turn off ad blockers for this page, then reload it.</p>}
    </div>
  );
}
