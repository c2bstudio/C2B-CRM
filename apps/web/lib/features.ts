import { useEffect, useState } from 'react';
import type { Features } from '@c2b/schemas';
import { api } from './api';

let asked: Promise<Features> | null = null;

/** What this server is set up for, asked once a visit; null until known. */
export function useFeatures(): Features | null {
  const [features, setFeatures] = useState<Features | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    // Asks again by itself, less and less often: what depends on it is hidden until then.
    const ask = (wait: number) => {
      asked ??= api<Features>('/v1/features').catch((err: unknown) => { asked = null; throw err; });
      asked.then((f) => { if (live) setFeatures(f); }, () => { if (live) timer = setTimeout(() => ask(Math.min(wait * 2, 60_000)), wait); });
    };
    ask(3000);
    return () => { live = false; clearTimeout(timer); };
  }, []);
  return features;
}
