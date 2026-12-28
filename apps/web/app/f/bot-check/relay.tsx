'use client';

import { useCallback } from 'react';
import { BotCheck } from '../../bot-check';

/** Hands each proof to the page around it, and to no other site. */
export function Relay({ to }: { to: string }) {
  const tell = useCallback((token: string) => window.parent.postMessage({ c2bBotCheck: token }, to), [to]);
  return <BotCheck onToken={tell} />;
}
