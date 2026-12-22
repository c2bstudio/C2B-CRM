import { useEffect, useState } from 'react';
import type { Features } from '@c2b/schemas';
import { api } from './api';

let asked: Promise<Features> | null = null;

/** What this server is set up for, asked once a visit; null until known, or when asking failed. */
export function useFeatures(): Features | null {
  const [features, setFeatures] = useState<Features | null>(null);
  useEffect(() => {
    let live = true;
    asked ??= api<Features>('/v1/features').catch((err: unknown) => { asked = null; throw err; });
    asked.then((f) => { if (live) setFeatures(f); }, () => {});
    return () => { live = false; };
  }, []);
  return features;
}
