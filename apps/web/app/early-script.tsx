'use client';

/** Runs while the page is being read, before the app's own scripts. On the client it is inert: React must not make a script that would never run. */
export function EarlyScript({ src, ask }: { src: string; ask: string }) {
  return <script src={src} data-ask={ask} type={typeof window === 'undefined' ? 'text/javascript' : 'text/plain'} suppressHydrationWarning />;
}
