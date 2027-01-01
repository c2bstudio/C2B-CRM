'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { addDomainInput, type Domain } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

const STATUS = { pending: 'Waiting for DNS', active: 'Works', failed: 'Not connected', removing: 'Being removed' } as const;

function CopyText({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex min-w-0 items-start gap-1">
      <span className="min-w-0 font-mono text-xs break-all select-all">{text}</span>
      <Button type="button" variant="ghost" size="icon" className="-my-2 size-8 shrink-0" aria-label={copied ? 'Copied' : `Copy ${label}`}
        onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})}>{copied ? <Check /> : <Copy />}</Button>
    </span>
  );
}

/** Connects one domain, says how it is doing and what to add at its DNS. Used for the app, for email and for landing pages. */
export function DomainCard({ kind, title, about, example, off, stopped, domain, onChange, children }: {
  kind: Domain['kind']; title: string; about: string; example: string;
  /** Why it cannot be connected now, if so. One that is there already can still be removed. */
  off: string | null;
  /** What became of a working one, when the plan no longer includes it. */
  stopped: string | null;
  domain: Domain | null; onChange: (domain: Domain | null) => void;
  /** More to set on it. It writes through `act`, so there is one write at a time. */
  children?: (busy: boolean, act: (work: () => Promise<Domain | null>) => Promise<void>) => ReactNode;
}) {
  const [host, setHost] = useState('');
  const [mailbox, setMailbox] = useState('hello');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [recovering, setRecovering] = useState(false);
  /** The same domain tried again keeps its id, so a lost answer never leaves one we do not know of. */
  const tried = useRef({ key: '', id: '' });

  /** While something is changed the card does not look by itself, and a look that began before it is not shown after it. */
  const changing = useRef(false);
  const changes = useRef(0);
  async function act(work: () => Promise<Domain | null>) {
    if (busy) return;
    changing.current = true;
    changes.current++;
    setBusy(true);
    setError(null);
    try {
      onChange(await work());
      setRecovering(false);
    } catch (err) {
      setError(errorMessage(err));
      // It may have been done though the answer was lost: show how it stands now.
      const unsure = !(err instanceof ApiFailure) || err.status >= 500 || err.status === 404;
      const now = unsure ? await look().catch(() => undefined) : undefined;
      if (now !== undefined) {
        setRecovering(false);
        if (JSON.stringify(now) !== JSON.stringify(domain)) { setError(null); onChange(now); }
      } else if (unsure) {
        setRecovering(true);
      }
    } finally { changing.current = false; setBusy(false); setAsking(false); }
  }
  // Ends by itself: the card looks again only after an answer. The server asks Cloudflare for up to 15 seconds.
  const look = () => api<{ app?: Domain | null; mail?: Domain | null; domain?: Domain | null }>(kind === 'site' ? '/v1/domains/site' : '/v1/brand', { signal: AbortSignal.timeout(20_000) })
    .then((r) => (kind === 'site' ? r.domain : kind === 'mail' ? r.mail : r.app) ?? null);
  useUnloadWarning(!domain && !off && (host.trim() !== '' || mailbox !== 'hello'));
  function add(e: FormEvent) {
    e.preventDefault();
    const key = `${host} ${mailbox}`;
    if (tried.current.key !== key) tried.current = { key, id: uuidv7() };
    const parsed = addDomainInput.safeParse({ id: tried.current.id, kind, host, ...(kind === 'mail' && { mailbox }) });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the domain');
    void act(async () => {
      const made = await api<Domain>('/v1/domains', { method: 'POST', body: parsed.data });
      setHost('');
      setMailbox('hello');
      return made;
    });
  }

  // DNS takes a while: look again by itself while this page is open.
  const id = domain?.id;
  const waiting = domain?.status === 'pending' || domain?.status === 'removing';
  const tell = useRef({ onChange, look });
  useEffect(() => { tell.current = { onChange, look }; });
  useEffect(() => {
    if (!recovering && (!id || !waiting)) return;
    let live = true;
    let t: ReturnType<typeof setTimeout>;
    // The next look starts after the last answer, so an older one never comes in after a newer.
    const again = () => { t = setTimeout(() => void (async () => {
      const now = changes.current;
      if (!changing.current && document.visibilityState === 'visible') await tell.current.look().then((d) => {
        if (live && now === changes.current) { setRecovering(false); if (JSON.stringify(d) !== JSON.stringify(domain)) setError(null); tell.current.onChange(d); }
      }, () => {}); // tried again in a moment
      if (live) again();
    })(), 20_000); };
    again();
    return () => { live = false; clearTimeout(t); };
  }, [id, waiting, recovering, kind, domain]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">{title}{domain && <Badge variant={domain.status === 'active' && !stopped ? 'brand' : 'outline'}>{domain.status === 'active' && stopped ? 'Paused' : STATUS[domain.status]}</Badge>}</CardTitle>
        <CardDescription>{about}</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {!domain && (off ? <p className="text-sm text-muted-foreground">{off}</p> : (
          <form onSubmit={add} noValidate className="flex flex-wrap items-end gap-2">
            {kind === 'mail' && <Field label="Name" htmlFor={`${kind}-mailbox`} className="w-28"><Input id={`${kind}-mailbox`} value={mailbox} maxLength={64} disabled={busy} autoCapitalize="none" spellCheck={false} onChange={(e) => setMailbox(e.target.value)} /></Field>}
            {kind === 'mail' && <span aria-hidden className="pb-2 text-sm">@</span>}
            <Field label="Domain" htmlFor={`${kind}-host`} className="min-w-0 flex-1 basis-52"><Input id={`${kind}-host`} value={host} maxLength={500} placeholder={example} disabled={busy} inputMode="url" autoCapitalize="none" spellCheck={false} onChange={(e) => setHost(e.target.value)} /></Field>
            <Button type="submit" disabled={busy || !host.trim()}>{busy ? 'Connecting…' : 'Connect'}</Button>
          </form>
        ))}
        {domain && (
          <>
            <p className="font-medium break-all">{domain.mailbox && `${domain.mailbox}@`}{domain.host}</p>
            {domain.status === 'active' && stopped && <p className="text-sm">{stopped}</p>}
            {domain.status === 'active' && !stopped && <p className="text-sm text-muted-foreground">{kind === 'mail' ? 'Emails go out from this address.' : <>It is connected. <a className="underline underline-offset-4" href={`https://${domain.host}`} target="_blank" rel="noreferrer">Open it</a>.</>} Keep the DNS records below in place.</p>}
            {domain.status === 'pending' && <p role="status" className="text-sm text-muted-foreground">Add {kind !== 'mail' || domain.records.length > 1 ? 'these records' : 'this record'} where your domain’s DNS is managed. The TXT record shows that the domain is yours.{kind === 'mail' && domain.records.length === 1 && ' Three more show here in a minute.'} It can take from some minutes to a day to be seen. Until then everything keeps its old address.</p>}
            {domain.status === 'failed' && <p role="alert" className="text-sm text-destructive">{domain.problem ? 'This domain could not be connected.' : 'We could not find the DNS records in two weeks.'} Until it works, everything uses our own address.</p>}
            {domain.status === 'removing' && <p role="status" className="text-sm text-muted-foreground">It is out of use. In a minute you can connect another.</p>}
            {domain.problem && domain.status !== 'removing' && <p className="text-sm break-words">What we were told: {domain.problem}</p>}
            {domain.status !== 'removing' && domain.records.length > 0 && (
              <ul className="grid gap-3" aria-label="DNS records">
                {domain.records.map((r) => (
                  <li key={r.name} className="grid gap-2 rounded-md border p-3 text-sm sm:grid-cols-[4rem_1fr_1fr]">
                    <div><p className="text-xs text-muted-foreground">Type</p>{r.type}</div>
                    <div className="min-w-0"><p className="text-xs text-muted-foreground">Name</p><CopyText text={r.name} label="the name" /></div>
                    <div className="min-w-0"><p className="text-xs text-muted-foreground">{r.type === 'TXT' ? 'Value' : 'Points to'}</p><CopyText text={r.value} label={r.type === 'TXT' ? 'the value' : 'what it points to'} /></div>
                  </li>
                ))}
              </ul>
            )}
            {kind !== 'mail' && domain.status !== 'active' && domain.status !== 'removing' && domain.host.split('.').length === 2 && (
              <p className="text-sm text-muted-foreground">Many DNS providers do not allow a CNAME on a domain without a first part. If yours refuses, connect www.{domain.host} instead.</p>
            )}
            {domain.status !== 'removing' && children?.(busy, act)}
            {domain.status !== 'removing' && (
              <div className="flex flex-wrap gap-2">
                {domain.status !== 'active' && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void act(() => api<Domain>(`/v1/domains/${domain.id}/check`, { method: 'POST', signal: AbortSignal.timeout(20_000) }))}>Check again</Button>}
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setAsking(true)}>Remove</Button>
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </CardContent>
      {domain && (
        <Dialog open={asking} onOpenChange={(open) => { if (!busy) setAsking(open); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove {domain.host}?</DialogTitle>
              <DialogDescription>{kind === 'mail' ? 'Emails go out from our own address again.' : 'Links that people already have to this domain stop working. New links use our own address again.'} Take its records out of your DNS too.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setAsking(false)}>Keep it</Button>
              <Button variant="destructive" disabled={busy} onClick={() => void act(async () => { await api(`/v1/domains/${domain.id}`, { method: 'DELETE' }); return { ...domain, status: 'removing' }; })}>{busy ? 'Removing…' : 'Remove'}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Card>
  );
}
