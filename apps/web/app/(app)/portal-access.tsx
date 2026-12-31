'use client';

import { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound } from 'lucide-react';
import type { ClientAnswer, IssuedPortalLink, PortalAccess } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';

const when = (at: string) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** Gives a contact a login to the client portal, or takes it away. */
export function PortalAccessCard({ contactId, email, canWrite, onChange }: { contactId: string; email: string | null; canWrite: boolean; onChange: () => void }) {
  const path = `/v1/contacts/${contactId}/portal`;
  const hasEmail = !!email;
  const [access, setAccess] = useState<PortalAccess | null | undefined>(undefined);
  const [url, setUrl] = useState<string | null>(null);
  const [emailed, setEmailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  /** Goes up with each change made here: read again, and an answer from before it is dropped. */
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    api<{ access: PortalAccess | null }>(path).then((r) => { if (live) setAccess(r.access); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [path, email, round]); // another address ends the access

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await work(); onChange(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const invite = () => act(async () => {
    const ask = (checkedEmail?: string) => api<IssuedPortalLink>(path, { method: 'POST', body: { checkedEmail } });
    let made: IssuedPortalLink;
    try {
      made = await ask();
    } catch (err) {
      if (!(err instanceof ApiFailure && err.code === 'check_person')) throw err;
      if (!confirm(`${err.message}\n\nIf not, make a new contact for them instead.`)) return;
      made = await ask(String(err.details.email));
    }
    setRound((n) => n + 1);
    setAccess(made.access);
    setUrl(made.url);
    setEmailed(made.emailed);
    setCopied(false);
  });
  const revoke = () => act(async () => {
    if (!confirm('End this client’s portal access? They are signed out at once.')) return;
    await api(path, { method: 'DELETE' });
    setRound((n) => n + 1);
    setUrl(null);
    setAccess((a) => a && { ...a, active: false, linkExpiresAt: null });
  });
  const clearMfa = () => act(async () => {
    if (!confirm('Turn off their two-factor sign-in? Do this only when you are sure it is them asking. Their password alone signs them in afterwards.')) return;
    await api(`${path}/2fa`, { method: 'DELETE' });
    setRound((n) => n + 1);
    setAccess((a) => a && { ...a, mfa: false });
  });
  async function copy() {
    field.current?.select();
    await navigator.clipboard?.writeText(url!).then(() => setCopied(true), () => {});
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Client portal</CardTitle>
        <CardDescription>
          {access === undefined ? 'Checking…' : !access ? 'They can sign in to follow projects, answer proposals and see invoices.' : !access.active ? 'Their access has ended.'
            : !access.ready ? 'Invited. Waiting for them to choose a password.' : access.lastSignInAt ? `Last signed in ${when(access.lastSignInAt)}.` : 'They have access.'}
        </CardDescription>
      </CardHeader>
      {canWrite && access !== undefined && (
        <CardContent className="grid gap-3">
          {url && (
            <div className="grid gap-1">
              <div className="flex gap-2">
                <Input ref={field} readOnly aria-label="Link for the client" value={url} onFocus={(e) => e.target.select()} />
                <Button variant="outline" size="icon" aria-label="Copy the link" onClick={() => void copy()}><Copy /></Button>
              </div>
              <p role="status" className="text-xs text-muted-foreground">{copied ? 'Copied.' : `${emailed ? 'We emailed it to the client. It' : 'Send this to the client yourself. It'} works once, for ${access?.ready ? 'an hour' : '7 days'}, and is not shown again.`}</p>
            </div>
          )}
          {!hasEmail && <p className="text-sm text-muted-foreground">Add and save an email first.</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy || !hasEmail} onClick={() => void invite()}><KeyRound /> {!access?.active ? 'Invite to the portal' : access.ready ? 'Make a reset link' : 'Make a new link'}</Button>
            {access?.active && access.mfa && <Button variant="ghost" disabled={busy} onClick={() => void clearMfa()}>Turn off two-factor</Button>}
            {access?.active && <Button variant="ghost" disabled={busy} onClick={() => void revoke()}>End access</Button>}
          </div>
        </CardContent>
      )}
      {error && <p role="alert" className="px-6 text-sm text-destructive">{error}</p>}
    </Card>
  );
}

const SAID = { accepted: 'accepted', declined: 'declined', approved: 'approved', changes: 'asked for changes to' } as const;

/** What the client said in the portal; nothing at all until they say something. Asked again whenever `about` changes: an edit makes an answer one about an earlier version. */
export function ClientAnswers({ kind, id, about, onShown }: { kind: 'projects' | 'quotes'; id: string; about?: object; onShown?: (about: object | undefined) => void }) {
  const [items, setItems] = useState<ClientAnswer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<object | undefined>(about);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    api<ClientAnswer[]>(`/v1/${kind}/${id}/answers`).then((a) => { if (live) { setItems(a); setChecked(about); setError(null); onShown?.(about); } }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [kind, id, about, onShown, tries]);
  if (!items.length && !error) return null;
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Client answers</CardTitle></CardHeader>
      <CardContent>
        {error ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error}<Button size="sm" variant="outline" onClick={() => setTries((n) => n + 1)}>Try again</Button></div> : (
          <ul className="grid gap-3 text-sm">
            {items.map((a) => (
              <li key={a.id} className="min-w-0 break-words">
                <p><span className="font-medium">{a.signedAs}</span> {SAID[a.answer]} {a.subject} <span className="text-muted-foreground">on {when(a.createdAt)}{checked !== about ? ', checking which version…' : !a.current && ', about an earlier version'}</span></p>
                {a.comment && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.comment}</p>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
