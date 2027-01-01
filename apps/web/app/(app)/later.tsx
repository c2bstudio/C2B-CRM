'use client';

import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Button } from '@c2b/ui/button';
import { LoadingLines } from './loading-parts';

/** Parts further down that wait their turn, in the order they are on the page. */
const waiting = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** The top of the page comes first; then one part at a time, so all is there soon also for who does not scroll. */
const FIRST_AFTER = 1500;
const THEN_AFTER = 400;
function turn(after: number) {
  if (timer || !waiting.size) return;
  timer = setTimeout(() => {
    timer = undefined;
    const [next] = waiting;
    if (next) { waiting.delete(next); next(); }
    turn(THEN_AFTER);
  }, after);
}

/** The same part, made when it is almost in view or when its turn has come. Once made it stays. */
export function later<P extends object>(Part: ComponentType<P>): ComponentType<P> {
  return function Later(props: P) {
    const [on, setOn] = useState(false);
    const box = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (on) return;
      const show = () => setOn(true);
      waiting.add(show);
      turn(FIRST_AFTER);
      const near = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) show(); }, { rootMargin: '400px' });
      near.observe(box.current!);
      return () => { waiting.delete(show); near.disconnect(); };
    }, [on]);
    return on ? <Part {...props} /> : <div ref={box} className="min-h-24"><LoadingLines /></div>;
  };
}

/** A part's own script. Asked for twice; when it still does not come (offline, or a new version is out) the page around it stays as it is. */
export const part = <P extends object>(load: () => Promise<ComponentType<P>>): Promise<ComponentType<P>> => load().catch(load).catch(() => NotLoaded as ComponentType<P>);

function NotLoaded() {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border bg-card p-4 text-sm">
      <span>This part could not load. Save what you typed, then load the page again.</span>
      <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Load the page again</Button>
    </div>
  );
}
