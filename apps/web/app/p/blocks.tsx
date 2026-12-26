'use client';

import { useEffect } from 'react';
import { Check } from 'lucide-react';
import type { LandingBlock } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { Booker } from '../f/booker';
import { VisitorForm } from '../f/visitor-form';

/** A landing page's blocks. In the editor's preview, forms and links stand still. */
export function Blocks({ blocks, preview }: { blocks: LandingBlock[]; preview?: boolean }) {
  const first = blocks.findIndex((b) => b.kind === 'heading');
  return <div className="grid grid-cols-1 gap-6">{blocks.map((b, n) => <Block key={n} b={b} main={n === first && !preview} preview={preview} />)}</div>;
}

function Block({ b, main, preview }: { b: LandingBlock; main: boolean; preview?: boolean }) {
  switch (b.kind) {
    case 'heading': return main ? <h1 className="text-3xl font-semibold text-balance break-words sm:text-4xl">{b.text}</h1> : <h2 className={`font-semibold text-balance break-words ${preview ? 'text-xl' : 'text-2xl'}`}>{b.text}</h2>;
    case 'text': return <p className="whitespace-pre-line break-words">{b.text}</p>;
    case 'points': return <ul className="grid grid-cols-1 gap-2">{b.items.map((t, n) => <li key={n} className="flex gap-2"><Check className="mt-1 size-4 shrink-0 text-brand-strong" aria-hidden /><span className="min-w-0 break-words">{t}</span></li>)}</ul>;
    case 'quote': return <figure className="border-l-2 border-brand pl-4"><blockquote className="whitespace-pre-line break-words">{b.text}</blockquote>{b.by && <figcaption className="mt-2 text-sm text-muted-foreground">{b.by}</figcaption>}</figure>;
    case 'button': return preview ? <Button type="button" size="lg" className="w-fit max-w-full" disabled>{b.label || 'Button'}</Button>
      : <Button asChild size="lg" className="w-full sm:w-fit"><a href={b.pageId ? `/p/${b.pageId}` : b.url!}>{b.label}</a></Button>;
    case 'form': return preview ? <Stand text="Your form shows here" /> : <section className="rounded-md border bg-card p-4 sm:p-6"><VisitorForm id={b.formId} next={b.nextPageId && `/p/${b.nextPageId}`} /></section>;
    case 'booking': return preview ? <Stand text="Your booking page shows here" /> : <section className="rounded-md border bg-card p-4 sm:p-6"><Booker id={b.bookingPageId} onPage /></section>;
  }
}

const Stand = ({ text }: { text: string }) => <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{text}</p>;

const counting = new Set<string>();

/** Counts the page once per visit; a reload in the same tab is the same visit. One that could not be sent is tried on the next load. */
export function CountVisit({ id }: { id: string }) {
  useEffect(() => {
    const key = `visited/${id}`;
    if (counting.has(id)) return;
    try { if (sessionStorage.getItem(key)) return; } catch { /* storage is blocked: the visit still counts */ }
    counting.add(id);
    api(`/v1/public-pages/${id}/visits`, { method: 'POST' })
      .then(() => { try { sessionStorage.setItem(key, '1'); } catch { /* as above */ } }, () => {}) // a count is never worth an error
      .finally(() => counting.delete(id));
  }, [id]);
  return null;
}
