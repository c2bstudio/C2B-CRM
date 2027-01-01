import type { ReactNode } from 'react';
import { Skeleton } from '@c2b/ui/skeleton';
import { cn } from '@c2b/ui/utils';

/** Said to screen readers at once; the bars show only when the wait is long enough to notice. */
function Waiting({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return <div role="status" className={cn('skeleton-late', className)}><span className="sr-only">{label}</span>{children}</div>;
}
const some = (n: number) => Array.from({ length: n }, (_, i) => i);

/** In a card or a dialog. */
export function LoadingLines({ label = 'Loading…' }: { label?: string }) {
  return <Waiting label={label} className="grid gap-2.5 py-1"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-3/5" /></Waiting>;
}

/** In the place of a list or a table. */
export function LoadingRows({ label = 'Loading…' }: { label?: string }) {
  return (
    <Waiting label={label} className="grid divide-y">
      {some(6).map((i) => <div key={i} className="flex items-center gap-4 px-4 py-3.5"><Skeleton className="h-4 w-2/5" /><Skeleton className="h-4 w-1/5 max-sm:hidden" /><Skeleton className="ml-auto h-4 w-16" /></div>)}
    </Waiting>
  );
}

/** In the place of a board with a column per stage. */
export function LoadingBoard({ label = 'Loading…' }: { label?: string }) {
  return (
    <Waiting label={label} className="flex gap-4 overflow-hidden">
      {some(4).map((i) => <div key={i} className="grid w-64 shrink-0 content-start gap-3 rounded-lg border bg-card p-3"><Skeleton className="h-4 w-24" /><Skeleton className="h-20" /><Skeleton className="h-20" /></div>)}
    </Waiting>
  );
}

const Box = ({ className }: { className?: string }) => (
  <div className={cn('grid content-start gap-4 rounded-xl border bg-card p-6', className)}><Skeleton className="h-4 w-32" /><Skeleton className="h-9" /><Skeleton className="h-9" /></div>
);

/** In the place of one record: its name, its details and the cards beside them. */
export function LoadingRecord({ label = 'Loading…' }: { label?: string }) {
  return (
    <Waiting label={label} className="grid gap-6">
      <div className="flex items-center gap-4"><Skeleton className="size-12" /><div className="grid flex-1 gap-2"><Skeleton className="h-6 w-1/3" /><Skeleton className="h-4 w-1/5" /></div></div>
      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]"><Box className="min-h-80" /><div className="grid content-start gap-6"><Box /><Box /></div></div>
    </Waiting>
  );
}

/** Any screen: a heading and something under it. */
export function LoadingPage() {
  return <Waiting label="Loading…" className="grid gap-6"><div className="grid gap-2"><Skeleton className="h-7 w-40" /><Skeleton className="h-4 w-64 max-w-full" /></div><Box className="min-h-80" /></Waiting>;
}

/** The whole app before it knows who is signed in. It is in the page itself, so it shows before any script has loaded. */
export function LoadingApp() {
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_1fr]">
      <div aria-hidden className="flex h-14 items-center gap-3 border-b bg-card px-4 md:hidden"><Skeleton className="size-6" /><Skeleton className="h-4 w-32" /></div>
      <div aria-hidden className="hidden h-dvh content-start gap-3 border-r bg-card p-4 md:grid"><Skeleton className="mb-4 h-8 w-40" />{some(10).map((i) => <Skeleton key={i} className="h-5 w-32" />)}</div>
      <main className="min-w-0 px-4 py-6 md:px-8 md:py-8"><div className="mx-auto max-w-6xl"><LoadingPage /></div></main>
    </div>
  );
}
