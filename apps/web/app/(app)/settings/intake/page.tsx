'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, KeyRound, PlugZap } from 'lucide-react';
import { createIntakeKeyInput, type IntakeKey, type IssuedIntakeKey } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure, API_URL } from '@/lib/api';
import { useSession } from '@/lib/session';
import { LoadingLines } from '../../loading-parts';

const message = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');
const ENDPOINT = `${API_URL}/v1/intake/leads`;

/** Owners and admins make the keys a website uses to send its enquiries in as leads. */
export default function IntakePage() {
  const { me } = useSession();
  const manage = me.role === 'owner' || me.role === 'admin';
  const [keys, setKeys] = useState<IntakeKey[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  /** Bumps on every make or revoke, so a list that was asked for earlier never lands over them. */
  const changes = useRef(0);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const load = useCallback(async () => {
    const asked = changes.current;
    try {
      const found = await api<IntakeKey[]>('/v1/intake-keys');
      if (here.current && asked === changes.current) setKeys(found);
    } catch (err) {
      if (here.current) setError(message(err));
    }
  }, []);
  useEffect(() => { if (manage) void load(); }, [manage, load]);

  async function revoke(k: IntakeKey) {
    if (!confirm(`Revoke “${k.name}”? Anything still using it stops sending leads at once.`)) return;
    setBusy(true);
    setError(null);
    try {
      const done = await api<IntakeKey>(`/v1/intake-keys/${k.id}`, { method: 'DELETE' });
      changes.current += 1;
      if (here.current) setKeys((list) => list?.map((x) => (x.id === done.id ? done : x)) ?? null);
    } catch (err) {
      if (here.current) setError(message(err));
    } finally {
      if (here.current) setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Lead intake</h1>
        <p className="text-sm text-muted-foreground">Send your website&apos;s enquiries straight into {me.workspace.name} as new leads.</p>
      </header>

      {!manage ? (
        <Alert><AlertTitle>Only owners and admins manage intake keys.</AlertTitle></Alert>
      ) : (
        <>
          {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
          <NewKey disabled={busy} onIssued={(k) => {
            changes.current += 1;
            // Before the first list arrives, load again rather than show only this key.
            if (keys === null) void load(); else setKeys((list) => [k, ...(list ?? [])]);
          }} />

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base"><KeyRound className="size-4" aria-hidden /> Keys</CardTitle>
              <CardDescription>Each website or tool gets its own key, so one can be revoked without touching the others.</CardDescription>
            </CardHeader>
            <CardContent>
              {keys === null && !error && <LoadingLines />}
              {keys?.length === 0 && <p className="text-sm text-muted-foreground">No keys yet. Make one above.</p>}
              {keys && keys.length > 0 && (
                <ul className="divide-y">
                  {keys.map((k) => (
                    <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-medium">
                          {k.name}
                          {k.revokedAt ? <Badge variant="outline">Revoked</Badge> : <Badge variant="success">Live</Badge>}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          <span className="font-mono">{k.prefix}…</span> · made {new Date(k.createdAt).toLocaleDateString()} ·{' '}
                          {k.lastUsedAt ? `last lead ${new Date(k.lastUsedAt).toLocaleString()}` : 'no leads yet'}
                        </div>
                      </div>
                      {!k.revokedAt && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void revoke(k)}>Revoke</Button>}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base"><PlugZap className="size-4" aria-hidden /> How to send leads</CardTitle>
              <CardDescription>From your website&apos;s server, never from the browser: the key must stay secret.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-2 text-sm">
              <p>POST JSON to <code className="rounded bg-muted px-1 font-mono text-xs break-all">{ENDPOINT}</code> with the header <code className="rounded bg-muted px-1 font-mono text-xs">Authorization: Bearer &lt;key&gt;</code>.</p>
              <p className="text-muted-foreground">
                Fields: <span className="font-mono text-xs">name</span> (required), <span className="font-mono text-xs">email, phone, company, source, service, budget, timeline, message, websiteUrl, scheduledSlot, scheduledStartIso, leadScore</span> (Hot, Warm or Nurture) and <span className="font-mono text-xs">attribution</span> (utm_source, utm_medium, utm_campaign, utm_term, referrer, landingPage). Send your own UUID as <span className="font-mono text-xs">id</span> to make retries safe.
              </p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function NewKey({ disabled, onIssued }: { disabled: boolean; onIssued: (k: IntakeKey) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<IssuedIntakeKey | null>(null);
  const [copied, setCopied] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const form = e.currentTarget;
    const parsed = createIntakeKeyInput.safeParse(Object.fromEntries(new FormData(form)));
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy(true);
    try {
      const made = await api<IssuedIntakeKey>('/v1/intake-keys', { method: 'POST', body: parsed.data });
      setIssued(made);
      setCopied(false);
      form.reset();
      onIssued(made.key);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.secret);
      setCopied(true);
    } catch {
      setError('Could not copy. Select the key and copy it yourself.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Make a key</CardTitle>
        <CardDescription>Name it after where it will be used, like “Website” or “Landing page”.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <form onSubmit={onSubmit} noValidate className="grid items-end gap-3 sm:grid-cols-[1fr_auto]">
          <Field label="Name" htmlFor="intake-name"><Input id="intake-name" name="name" autoComplete="off" maxLength={80} placeholder="Website" /></Field>
          <Button type="submit" disabled={busy || disabled}>{busy ? 'Making…' : 'Make key'}</Button>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {issued && (
          <Alert>
            <AlertTitle>Key for {issued.key.name}</AlertTitle>
            <AlertDescription className="grid gap-2">
              <span>Copy it now and keep it on your website&apos;s server. It is shown only once; if it is lost, make a new key and revoke this one.</span>
              <div className="flex gap-2">
                <Input readOnly value={issued.secret} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" aria-label="Intake key" />
                <Button type="button" variant="outline" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy'}</Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
