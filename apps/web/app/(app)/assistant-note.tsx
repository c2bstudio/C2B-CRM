'use client';

import { useEffect, useState } from 'react';

/** Says that the assistant does not answer, and when it does again. It stays on the page, so a screen reader hears both. */
export function AssistantNote({ ready }: { ready: boolean }) {
  const [wasAway, setWasAway] = useState(false);
  useEffect(() => { if (!ready) setWasAway(true); }, [ready]);
  const text = !ready ? 'The assistant does not answer right now. Its buttons work again by themselves.' : wasAway ? 'The assistant answers again.' : '';
  return <p role="status" className={text ? 'text-sm text-muted-foreground' : 'sr-only'}>{text}</p>;
}
