'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Mail } from 'lucide-react';
import type { ConversationPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { ComposeDialog, useMailSettings } from './inbox/compose';

/** Emails with this person. Shows nothing while there are none and no way to write one. */
export function RecordMail({ entity, recordId, email, canWrite }: { entity: 'contact' | 'lead'; recordId: string; email: string | null; canWrite: boolean }) {
  const router = useRouter();
  const { settings, error: noSettings, retry } = useMailSettings();
  const [page, setPage] = useState<ConversationPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    setError(null);
    try {
      const next = await api<ConversationPage>(`/v1/inbox?status=all&limit=10&${entity}Id=${recordId}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (g === gen.current) setPage((had) => (cursor && had ? { ...next, items: [...had.items, ...next.items] } : next));
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [entity, recordId]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);
  const canSend = canWrite && email !== null && Boolean(settings?.from.mine || settings?.from.team);
  const unknown = canWrite && email !== null && !settings ? noSettings : null; // whether they can write is not known
  if (!error && !page?.items.length && !canSend && !unknown) return null;
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">Conversations</CardTitle>
        {canSend && <Button size="sm" variant="outline" onClick={() => setWriting(true)}><Mail /> Write an email</Button>}
      </CardHeader>
      <CardContent className="grid gap-3">
        {unknown && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">We could not check whether you can write an email here: {unknown}<Button size="sm" variant="outline" onClick={retry}>Try again</Button></div>}
        {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error}<Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button></div>}
        {!page ? !error && <p className="text-sm text-muted-foreground">Loading…</p> : page.items.length === 0 ? <p className="text-sm text-muted-foreground">Nothing here yet.</p> : (
          <ul className="divide-y rounded-lg border">
            {page.items.map((c) => (
              <li key={c.id}>
                <Link href={`/inbox?c=${c.id}`} className="grid gap-0.5 p-3 hover:bg-muted/40">
                  <span className="truncate text-sm font-medium">{c.subject || 'Conversation'}</span>
                  <span className="truncate text-sm text-muted-foreground">{c.preview}</span>
                  <span className="text-xs text-muted-foreground">{new Date(c.lastMessageAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {page?.nextCursor && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load(page.nextCursor!)}>Show more</Button>}
      </CardContent>
      {writing && <ComposeDialog start={{ to: email ?? '', about: entity === 'contact' ? { contactId: recordId } : { leadId: recordId } }} onClose={() => setWriting(false)} onSent={(c) => router.push(`/inbox?c=${c.id}`)} />}
    </Card>
  );
}
