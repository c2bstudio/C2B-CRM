'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Trash2 } from 'lucide-react';
import { createSavedReplyInput, updateSavedReplyInput, type CreateSavedReplyInput, type MailSettings, type SavedReply, type UpdateSavedReplyInput } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { LoadingLines } from '../../loading-parts';

/** Settings › Inbox email: where mail comes in, and answers the team keeps. */
export default function MailSettingsPage() {
  const { me } = useSession();
  return <Page key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} canWrite={me.role !== 'viewer'} />;
}

function Page({ canManage, canWrite }: { canManage: boolean; canWrite: boolean }) {
  const features = useFeatures();
  const [settings, setSettings] = useState<MailSettings | null>(null);
  const [replies, setReplies] = useState<SavedReply[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Goes up with each answer added, which empties the form for the next. */
  const [added, setAdded] = useState(0);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const [s, r] = await Promise.all([api<MailSettings>('/v1/mail'), api<SavedReply[]>('/v1/saved-replies')]);
      if (g !== gen.current) return;
      setSettings(s);
      setReplies(r);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function makeAddress() {
    gen.current++; // what is still being loaded does not know the address yet
    setBusy(true);
    setError(null);
    try { setSettings(await api<MailSettings>('/v1/mail/address', { method: 'POST' })); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Inbox email</h1>
        <p className="text-sm text-muted-foreground">Read and answer email next to your website chats. Everyone in the workspace reads the inbox.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{!settings && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
      {!settings && !error && <LoadingLines />}
      {settings && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">An address for the workspace</CardTitle>
            <CardDescription>Forward mail such as info@ or hello@ to it, in the settings of your mail service. The whole team can answer; answers go out in your workspace’s name.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {features?.mailIn && settings.address && !settings.receiving && <Alert variant="destructive"><AlertTitle>Email to this address may not be coming in right now. We keep checking. If this stays, tell whoever runs this server.</AlertTitle></Alert>}
            {settings.waiting > 0 && <Alert variant="destructive"><AlertTitle>{settings.waiting === 1 ? 'One email came' : `${settings.waiting} emails came`} in that we could not read yet. We keep trying for thirty days.</AlertTitle></Alert>}
            {features && !features.mailIn ? <Alert><AlertTitle>Receiving email is not set up on this server yet.</AlertTitle></Alert>
              : settings.address ? <Address address={settings.address} />
                : !settings.receiving ? <div className="grid gap-2 text-sm"><p>This server is still checking that email reaches it. That takes a few minutes.</p><Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Check again</Button></div>
                : canManage ? <Button disabled={busy || !features} onClick={() => void makeAddress()}>{busy ? 'One moment…' : 'Make the address'}</Button>
                  : <p className="text-sm text-muted-foreground">There is none yet. An owner or admin can make it.</p>}
          </CardContent>
        </Card>
      )}
      {settings && canWrite && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Your own Gmail</CardTitle>
            <CardDescription>{settings.from.mine ? <>Connected: <span className="break-all">{settings.from.mine}</span></> : 'Your mail with contacts and leads comes in, and your answers go out from your own address.'}</CardDescription>
          </CardHeader>
          <CardContent><Button asChild variant="outline"><Link href="/settings/google">{settings.from.mine ? 'Change' : 'Connect Gmail'}</Link></Button></CardContent>
        </Card>
      )}
      {replies && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Saved answers</CardTitle>
            <CardDescription>For what you write often. Pick one while answering, then change what you need.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6">
            {replies.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
            {replies.map((r) => <Reply key={r.id} reply={r} canWrite={canWrite} onChanged={load} onSaved={(now) => { gen.current++; setReplies((had) => had?.map((x) => (x.id === now.id && now.revision > x.revision ? now : x)) ?? null); }} />)}
            {canWrite && <NewReply key={added} onAdded={async () => { await load(); setAdded((n) => n + 1); }} />}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function Address({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    (document.getElementById('mail-address') as HTMLInputElement | null)?.select();
    // Without clipboard access the text stays selected, ready to copy by hand.
    await navigator.clipboard?.writeText(address).then(() => setCopied(true), () => {});
  }
  return (
    <div className="flex items-end gap-2">
      <Field label="Forward mail to" htmlFor="mail-address" className="min-w-0 flex-1"><Input id="mail-address" readOnly value={address} onFocus={(e) => e.target.select()} /></Field>
      <Button variant="outline" size="icon" aria-label="Copy the address" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}</Button>
    </div>
  );
}

function Reply({ reply, canWrite, onChanged, onSaved }: { reply: SavedReply; canWrite: boolean; onChanged: () => Promise<void>; onSaved: (now: SavedReply) => void }) {
  const { error, busy, done, run } = useSave(updateSavedReplyInput);
  /** What the fields started from. */
  const [base, setBase] = useState(reply);
  const [name, setName] = useState(reply.name);
  const [body, setBody] = useState(reply.body);
  const [note, setNote] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const dirty = name !== base.name || body !== base.body;
  const take = (r: SavedReply) => { setBase(r); setName(r.name); setBody(r.body); };
  // A newer version fills the fields, but never over what is being typed: then it is shown next to it.
  const newer = reply.revision > base.revision;
  if (newer && !dirty && !busy) take(reply);
  useUnloadWarning(dirty);
  const off = busy || deleting || !canWrite;
  async function remove() {
    if (!confirm(`Delete “${reply.name}”?`)) return;
    setDeleting(true);
    setNote(null);
    try {
      await api(`/v1/saved-replies/${reply.id}?expectedRevision=${reply.revision}`, { method: 'DELETE' }).catch((err: unknown) => { if (!(err instanceof ApiFailure && err.status === 404)) throw err; });
      await onChanged();
    } catch (err) {
      setNote(errorMessage(err));
      if (err instanceof ApiFailure && err.status === 409) await onChanged();
    } finally {
      setDeleting(false);
    }
  }
  return (
    <form noValidate className="grid gap-3 border-b pb-6 last:border-0" onSubmit={(e: FormEvent) => {
      e.preventDefault();
      setNote(null);
      void run({ name, body, expectedRevision: reply.revision }, async (data: UpdateSavedReplyInput) => {
        try {
          const now = await api<SavedReply>(`/v1/saved-replies/${reply.id}`, { method: 'PATCH', body: data });
          take(now);
          onSaved(now); // also when the list cannot be loaded again
        } catch (err) {
          if (err instanceof ApiFailure && err.status === 409) await onChanged();
          throw err;
        }
        await onChanged();
      });
    }}>
      <Field label="Name" htmlFor={`n-${reply.id}`}><Input id={`n-${reply.id}`} maxLength={100} value={name} disabled={off} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Answer" htmlFor={`b-${reply.id}`}><Textarea id={`b-${reply.id}`} rows={3} maxLength={5000} value={body} disabled={off} onChange={(e) => setBody(e.target.value)} /></Field>
      {newer && dirty && !busy && (
        <div className="grid gap-2 rounded-md border p-3 text-sm">
          <p>Someone else saved this version. Saving yours replaces it.</p>
          <p className="break-words whitespace-pre-wrap text-muted-foreground"><span className="font-medium">{reply.name}</span>{'\n'}{reply.body}</p>
          <Button type="button" size="sm" variant="outline" className="w-fit" onClick={() => take(reply)}>Use theirs</Button>
        </div>
      )}
      {(error ?? note) && <p role="alert" className="text-sm text-destructive">{error ?? note}</p>}
      {canWrite && (
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="icon" disabled={off} aria-label={`Delete ${reply.name}`} onClick={() => void remove()}><Trash2 /></Button>
          <span className="flex items-center gap-3"><SavedNote show={done && !dirty} /><Button type="submit" size="sm" variant="outline" disabled={off || !dirty}>{busy ? 'Saving…' : 'Save'}</Button></span>
        </div>
      )}
    </form>
  );
}

function NewReply({ onAdded }: { onAdded: () => Promise<void> }) {
  const { error, busy, run } = useSave(createSavedReplyInput);
  const [id] = useState(uuidv7);
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  useUnloadWarning(Boolean(name || body));
  return (
    <form noValidate className="grid gap-3" onSubmit={(e: FormEvent) => {
      e.preventDefault();
      void run({ id, name, body }, async (data: CreateSavedReplyInput) => { await api('/v1/saved-replies', { method: 'POST', body: data }); await onAdded(); });
    }}>
      <h3 className="text-sm font-semibold">Add one</h3>
      <Field label="Name" htmlFor="new-name"><Input id="new-name" maxLength={100} value={name} disabled={busy} placeholder="Prices" onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Answer" htmlFor="new-body"><Textarea id="new-body" rows={3} maxLength={5000} value={body} disabled={busy} onChange={(e) => setBody(e.target.value)} /></Field>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" size="sm" className="ml-auto w-fit" disabled={busy || !name.trim() || !body.trim()}>{busy ? 'Saving…' : 'Add'}</Button>
    </form>
  );
}
