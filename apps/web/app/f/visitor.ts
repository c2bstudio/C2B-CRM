import { useEffect, useRef } from 'react';

/** The campaign, from this page's address: the embed script passes on the outer page's. */
export function attribution() {
  const q = new URLSearchParams(window.location.search);
  const got = {
    utm_source: q.get('utm_source'), utm_medium: q.get('utm_medium'), utm_campaign: q.get('utm_campaign'), utm_term: q.get('utm_term'),
    landingPage: q.get('landing'), referrer: q.get('referrer'),
  };
  return Object.fromEntries(Object.entries(got).filter(([, v]) => v));
}

/** For a page shown in a frame on someone's website: tells the embed script how tall it is. */
export function useFrame() {
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.parent === window || !root.current) return;
    // Plain white sits better on most websites than the app's own background.
    document.body.style.background = '#fff';
    // Any site may frame this page, and a height gives nothing away.
    const tell = new ResizeObserver(() => { if (root.current) window.parent.postMessage({ c2bFormHeight: root.current.offsetHeight }, '*'); });
    tell.observe(root.current);
    return () => tell.disconnect();
  }, []);
  return root;
}
