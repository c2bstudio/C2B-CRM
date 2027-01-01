'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { BookOpen, Bot, Check, Copy, KeyRound, Pencil, Plus, Send, Trash2, Webhook as WebhookIcon } from 'lucide-react';
import {
  API_RESOURCES, CONNECTOR_SCOPES, createApiKeyInput, createWebhookInput, updateWebhookInput, WEBHOOK_EVENTS,
  type ApiKey, type ApiResource, type ApiScope, type IssuedApiKey, type IssuedWebhook, type Webhook, type WebhookDelivery, type WebhookDeliveryPage, type WebhookEvent,
} from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, API_URL, ApiFailure } from '@/lib/api';
import { errorMessage, useDirtyGuard, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';

/** Settings › API and webhooks: owners and admins connect other tools. */
export default function ApiPage() {
  const { me } = useSession();
  const manage = me.role === 'owner' || me.role === 'admin';
  /** Goes up when a key is revoked: that turns off the webhooks it set up. */
  const [revoked, setRevoked] = useState(0);
  return (
    <div key={me.workspace.id} className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">API and webhooks</h1>
          <p className="text-sm text-muted-foreground">Connect Claude, Zapier, n8n or your own tools to {me.workspace.name}.</p>
        </div>
        <Button asChild variant="outline"><Link href="/developers" target="_blank"><BookOpen /> How to use it</Link></Button>
      </header>
      {manage ? <><Keys onRevoked={() => setRevoked((n) => n + 1)} /><Assistant /><Webhooks revoked={revoked} /></> : <Alert><AlertTitle>Only owners and admins manage these.</AlertTitle></Alert>}
    </div>
  );
}

/** A list from the API that an older answer never overwrites. */
function useList<T extends { id: string }>(path: string) {
  const [items, setItems] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const found = await api<T[]>(path);
      if (g === gen.current) setItems(found);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [path]);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  return { items, error, load };
}

function ListState({ list, empty }: { list: { items: unknown[] | null; error: string | null; load: () => Promise<void> }; empty: string }) {
  if (list.error) return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{list.error}<Button size="sm" variant="outline" onClick={() => void list.load()}>Try again</Button></div>;
  if (!list.items) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return list.items.length ? null : <p className="text-sm text-muted-foreground">{empty}</p>;
}

function Secret({ title, value, label, children }: { title: string; value: string; label: string; children: ReactNode }) {
  return (
    <Alert>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="grid gap-2">
        <span>{children}</span>
        <Copyable label={label} value={value} />
      </AlertDescription>
    </Alert>
  );
}

const NAMES: Record<ApiResource, string> = {
  leads: 'Leads', contacts: 'Contacts', companies: 'Companies', deals: 'Deals', tasks: 'Tasks', projects: 'Projects', proposals: 'Proposals', invoices: 'Invoices', webhooks: 'Webhooks',
};
type Access = '' | 'read' | 'both';
const FOR_CONNECTORS: Partial<Record<ApiResource, Access>> = Object.fromEntries(API_RESOURCES.map((r) => [r, CONNECTOR_SCOPES.includes(`${r}:write`) ? 'both' : 'read']));
/** Webhooks decide where data is sent, so an assistant that reads other people's words gets no say in them. */
const FOR_CLAUDE = { ...FOR_CONNECTORS, webhooks: '' as const };

function Keys({ onRevoked }: { onRevoked: () => void }) {
  const list = useList<ApiKey>('/v1/api-keys');
  const { error, busy, run } = useSave(createApiKeyInput);
  const id = useRef(uuidv7());
  const [name, setName] = useState('');
  const [access, setAccess] = useState<Partial<Record<ApiResource, Access>>>({});
  const [issued, setIssued] = useState<IssuedApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useUnloadWarning(!!name.trim() || Object.values(access).some(Boolean));

  function make(e: FormEvent) {
    e.preventDefault();
    if (revoking) return;
    setFailed(null);
    const scopes = API_RESOURCES.flatMap((r): ApiScope[] => (access[r] === 'both' ? [`${r}:read`, `${r}:write`] : access[r] ? [`${r}:read`] : []));
    void run({ id: id.current, name, scopes }, async (data) => {
      setIssued(await api<IssuedApiKey>('/v1/api-keys', { method: 'POST', body: data }).catch((err: unknown) => {
        // The list shows the key an earlier try made; the next press makes another.
        if (err instanceof ApiFailure && err.code === 'already_made') { id.current = uuidv7(); void list.load(); }
        throw err;
      }));
      id.current = uuidv7();
      setName('');
      setAccess({});
      void list.load();
    });
  }
  async function revoke(k: ApiKey) {
    if (revoking || busy || !confirm(`Revoke “${k.name}”? Anything still using it stops at once, and webhooks it set up are turned off.`)) return;
    setRevoking(true);
    setFailed(null);
    try {
      await api(`/v1/api-keys/${k.id}`, { method: 'DELETE' });
      setIssued((now) => (now?.key.id === k.id ? null : now));
      onRevoked();
      await list.load();
    } catch (err) {
      setFailed(errorMessage(err));
    } finally {
      setRevoking(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><KeyRound className="size-4" aria-hidden /> API keys</CardTitle>
        <CardDescription>One for each tool. A key works as you, so it stops if you leave, and does only what you allow here.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <form onSubmit={make} noValidate>
          <fieldset disabled={busy || revoking} className="grid min-w-0 gap-4">
            <Field label="Name" htmlFor="key-name"><Input id="key-name" autoComplete="off" maxLength={60} placeholder="Zapier" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3">
              {API_RESOURCES.map((r) => (
                <Field key={r} label={NAMES[r]} htmlFor={`key-${r}`}>
                  <NativeSelect id={`key-${r}`} value={access[r] ?? ''} onChange={(e) => setAccess((a) => ({ ...a, [r]: e.target.value as Access }))}>
                    <option value="">No access</option>
                    <option value="read">Read</option>
                    <option value="both">Read and change</option>
                  </NativeSelect>
                </Field>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit"><Plus /> {busy ? 'Making…' : 'Make key'}</Button>
              <Button type="button" variant="outline" onClick={() => setAccess(FOR_CLAUDE)}>Set the usual access for Claude</Button>
              <Button type="button" variant="outline" onClick={() => setAccess(FOR_CONNECTORS)}>Set the usual access for Zapier or n8n</Button>
            </div>
            <p className="text-xs text-muted-foreground">API address: <code className="font-mono break-all select-all">{API_URL}</code></p>
          </fieldset>
          {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        </form>
        {issued && <Secret key={issued.key.id} title={`Key for ${issued.key.name}`} value={issued.secret} label="API key">Copy it now. It is shown only once; if it is lost, make a new one and revoke this.</Secret>}
        {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
        <ListState list={list} empty="No keys yet." />
        {!!list.items?.length && (
          <ul className="divide-y">
            {list.items.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    <span className="break-words">{k.name}</span>
                    {k.revokedAt ? <Badge variant="outline">Revoked</Badge> : k.actsAs ? <Badge variant="success">Live</Badge> : <Badge variant="outline">Stopped: its person left</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground"><span className="font-mono">{k.prefix}…</span>{k.actsAs && ` · works as ${k.actsAs}`} · {k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toLocaleString()}` : 'not used yet'}</p>
                  <p className="text-xs text-muted-foreground">{API_RESOURCES.flatMap((r) => (k.scopes.includes(`${r}:write`) ? [`${NAMES[r]} (${k.scopes.includes(`${r}:read`) ? 'read and change' : 'change'})`] : k.scopes.includes(`${r}:read`) ? [`${NAMES[r]} (read)`] : [])).join(', ')}</p>
                </div>
                {!k.revokedAt && <Button variant="ghost" size="sm" disabled={revoking || busy} aria-label={`Revoke ${k.name}`} onClick={() => void revoke(k)}>Revoke</Button>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** How to give Claude a key: its connector form, or one command for Claude Code. */
function Assistant() {
  const url = `${API_URL}/v1/mcp`;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><Bot className="size-4" aria-hidden /> Connect Claude</CardTitle>
        <CardDescription>Ask Claude about your leads, deals and invoices, or have it add and change them. It can do what its key allows. It cannot delete anything.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm">
        <ol className="grid list-decimal gap-2 pl-5">
          <li>Make a key above, named Claude. Choose Read for everything it should only look at.</li>
          <li>In Claude, add a custom connector with the address below. For the sign-in method choose API key, paste your key and send it as <code className="font-mono">Authorization: Bearer</code>. If the form has Request headers instead, add <code className="font-mono">authorization</code> with the value <code className="font-mono">Bearer</code>, a space and your key.</li>
          <li>Ask it something, like “Which leads has nobody followed up this week?”</li>
        </ol>
        <Copyable label="Address for the connector" value={url} />
        <Copyable label="Or, for Claude Code, put your key in the environment variable CRM_KEY and run this as it is" value={`claude mcp add --transport http crm ${url} --header 'Authorization: Bearer \${CRM_KEY}'`} />
        <p className="text-xs text-muted-foreground">In a team, only its owners can add a connector, and everyone who uses it works with this one key. What Claude reads here is sent to its maker, Anthropic, so give it only what it needs. Other assistants that speak the Model Context Protocol connect the same way.</p>
      </CardContent>
    </Card>
  );
}

function Copyable({ label, value }: { label: string; value: string }) {
  const id = useId();
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="font-medium">{label}</label>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
        <Button type="button" variant="outline" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true), () => setCopied(false))}>{copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy'}</Button>
      </div>
      {copied === false && <span role="alert" className="text-destructive">Could not copy. Select it and copy it yourself.</span>}
    </div>
  );
}

function Webhooks({ revoked }: { revoked: number }) {
  const list = useList<Webhook>('/v1/webhooks');
  const { load } = list;
  useEffect(() => { if (revoked) void load(); }, [revoked, load]);
  const [editing, setEditing] = useState<Webhook | 'new' | null>(null);
  const [showing, setShowing] = useState<Webhook | null>(null);
  const [issued, setIssued] = useState<{ url: string; secret: string } | null>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><WebhookIcon className="size-4" aria-hidden /> Webhooks</CardTitle>
        <CardDescription>We call your address within seconds of something happening here, and keep trying for a day if it does not answer.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Button className="w-fit" onClick={() => { setIssued(null); setEditing('new'); }}><Plus /> Add a webhook</Button>
        {issued && <Secret key={issued.secret} title="Signing secret" value={issued.secret} label="Signing secret">For {issued.url}. Your side uses it to check that a call came from us, so put it in place there. Copy it now; it is not shown again.</Secret>}
        <ListState list={list} empty="No webhooks yet." />
        {!!list.items?.length && (
          <ul className="divide-y">
            {list.items.map((w) => (
              <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 font-medium break-all">{w.url}</span>
                    {!w.active ? <Badge variant="outline">Off</Badge> : w.failingSince ? <Badge variant="outline" className="border-destructive/40 text-destructive">Failing</Badge> : <Badge variant="success">On</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">{w.events.map((e) => WEBHOOK_EVENTS[e].label).join(', ')}</p>
                  {w.gaveUpAt && <p className="text-xs text-destructive">Turned off on {new Date(w.gaveUpAt).toLocaleString()} after a day of failures. Fix your side, then turn it on again.</p>}
                  {w.handedOver && <p className="text-xs text-destructive">Turned off when this workspace was handed over. Edit it to check where it goes and get a new signing secret.</p>}
                  {w.ownerless && !w.handedOver && <p className="text-xs text-destructive">Whoever set this up has left or may no longer manage it. Edit it and check where it goes: save it to answer for it, or delete it.</p>}
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" size="sm" aria-label={`Calls to ${w.url}`} onClick={() => setShowing(w)}>Calls</Button>
                  <Button variant="ghost" size="sm" aria-label={`Edit ${w.url}`} onClick={() => { setIssued(null); setEditing(w); }}><Pencil /> Edit</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {editing && (
          <WebhookDialog webhook={editing === 'new' ? null : editing} onClose={() => { setEditing(null); void list.load(); }}
            onDone={(w) => { setEditing(null); if (w?.secret) setIssued({ url: w.url, secret: w.secret }); void list.load(); }} />
        )}
        {showing && <Calls webhook={showing} onClose={() => { setShowing(null); void list.load(); }} />}
      </CardContent>
    </Card>
  );
}

function WebhookDialog({ webhook: opened, onClose, onDone }: { webhook: Webhook | null; onClose: () => void; onDone: (w?: IssuedWebhook) => void }) {
  const guard = useDirtyGuard(onClose);
  const creating = useSave(createWebhookInput);
  const updating = useSave(updateWebhookInput);
  const [id] = useState(uuidv7);
  /** What is stored, as last seen: newer than what was opened once a save was refused as stale. */
  const [webhook, setWebhook] = useState(opened);
  const [url, setUrl] = useState(opened?.url ?? '');
  const [events, setEvents] = useState<WebhookEvent[]>(opened?.events ?? []);
  const [active, setActive] = useState(opened?.active ?? true);
  const [deleting, setDeleting] = useState(false);
  /** It got a new secret since it was opened, which was not shown here. */
  const [unseen, setUnseen] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const busy = creating.busy || updating.busy || deleting;

  /** Shows what someone else saved in every field not changed here, so the next save keeps both. */
  async function refresh(): Promise<string> {
    const now = (await api<Webhook[]>('/v1/webhooks')).find((w) => w.id === webhook!.id);
    if (!now) return 'Someone deleted this webhook. Close this.';
    if (url === webhook!.url) setUrl(now.url);
    if (events.join() === webhook!.events.join()) setEvents(now.events);
    if (active === webhook!.active || now.handedOver) setActive(now.active);
    if (now.handedOver) setUnseen(false);
    else if (webhook!.handedOver) setUnseen(true);
    setWebhook(now);
    return 'Someone changed this webhook since you opened it. What you had not changed now shows their version. Look at it, then save again.';
  }
  const change = (over: { newSecret?: true; url?: string } = {}) => void updating.run({
    expectedRevision: webhook!.revision, ...(url !== webhook!.url && { url }), ...(events.join() !== webhook!.events.join() && { events }), ...(active !== webhook!.active && { active }), ...over,
  }, async (data) => {
    const saved = await api<IssuedWebhook>(`/v1/webhooks/${webhook!.id}`, { method: 'PATCH', body: data }).catch(async (err: unknown) => {
      if (err instanceof ApiFailure && err.code === 'stale') throw new ApiFailure(409, 'stale', await refresh());
      throw err;
    });
    guard.clean();
    onDone(saved);
  });
  function submit(e: FormEvent) {
    e.preventDefault();
    setFailed(null);
    if (webhook?.handedOver) return change({ url, newSecret: true });
    if (webhook) {
      if (webhook.ownerless) return change({ url }); // saving it as it is counts
      if (url === webhook.url && active === webhook.active && events.join() === webhook.events.join()) return onClose();
      return change();
    }
    void creating.run({ id, url, events }, async (data) => {
      const made = await api<IssuedWebhook>('/v1/webhooks', { method: 'POST', body: data });
      guard.clean();
      onDone(made);
    });
  }
  async function remove() {
    if (!confirm('Delete this webhook? Calls that are waiting are not sent. One that is on its way is finished first, which can take a few seconds.')) return;
    setDeleting(true);
    setFailed(null);
    try {
      await api(`/v1/webhooks/${webhook!.id}`, { method: 'DELETE' });
      guard.clean();
      onDone();
    } catch (err) {
      setFailed(errorMessage(err));
      setDeleting(false);
    }
  }
  const error = failed ?? creating.error ?? updating.error;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{webhook ? 'Edit webhook' : 'Add a webhook'}</DialogTitle>
          <DialogDescription>Zapier and n8n give you this address when you start with a webhook.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            {webhook?.handedOver && <p className="text-sm">This is from before the workspace was handed over. Check that the address is yours. Saving makes a new signing secret, and the old one no longer works: put the new one in place on your side, then turn this on.</p>}
            <Field label="Address" htmlFor="hook-url">
              <Input id="hook-url" type="url" autoComplete="off" maxLength={500} placeholder="https://example.com/hook" value={url} onChange={(e) => { guard.touch(); setUrl(e.target.value); }} />
            </Field>
            {webhook && url !== webhook.url && <p className="text-sm text-muted-foreground">Calls still waiting for the old address are not sent to the new one. One that is on its way there is finished first, which can take a few seconds. You can send them again from Calls.</p>}
            <fieldset className="grid min-w-0 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
              <legend className="mb-2 text-sm font-medium">Tell it about</legend>
              {(Object.keys(WEBHOOK_EVENTS) as WebhookEvent[]).map((e) => (
                <label key={e} className="flex items-center gap-2">
                  <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={events.includes(e)}
                    onChange={(x) => { guard.touch(); setEvents((had) => (x.target.checked ? [...had, e] : had.filter((y) => y !== e))); }} />
                  {WEBHOOK_EVENTS[e].label}
                </label>
              ))}
            </fieldset>
            {webhook && !webhook.handedOver && (
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" className="size-4 accent-primary" checked={active} disabled={unseen && !active} onChange={(e) => { guard.touch(); setActive(e.target.checked); }} /> On
              </label>
            )}
            {unseen && <p className="text-sm text-muted-foreground">It has a new signing secret since you opened this. If you do not have it, use New secret to make another one, then turn the webhook on.</p>}
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap justify-between gap-2">
            {webhook && (
              <div className="flex flex-wrap gap-1">
                <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
                {!webhook.handedOver && <Button type="button" variant="ghost" disabled={busy} onClick={() => { if (confirm('Make a new signing secret? The old one works for one more day, so put the new one in place on your side before then.')) { setFailed(null); change({ newSecret: true }); } }}>New secret</Button>}
              </div>
            )}
            <div className="ml-auto flex gap-2">
              <Button type="button" variant="ghost" disabled={busy} onClick={guard.close}>Cancel</Button>
              <Button type="submit" disabled={busy}>{creating.busy || updating.busy ? 'Saving…' : 'Save'}</Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const WHY: Record<string, string> = {
  timeout: 'No answer within 10 seconds', dns: 'The address does not exist', connection: 'Could not connect', certificate: 'Its certificate is not valid',
  blocked: 'Not a public address', turned_off: 'Not sent: the webhook was off', moved: 'Not sent: the address was changed', unknown: 'It was being sent when the webhook changed, so it may have arrived',
};
const outcome = (d: WebhookDelivery) => (d.lastError ? (d.lastError === 'http' ? `It answered ${d.lastStatus}` : WHY[d.lastError] ?? 'Failed') : d.status === 'sent' ? `It answered ${d.lastStatus}` : d.attempts ? 'No answer yet' : 'Not tried yet');

function Calls({ webhook, onClose }: { webhook: Webhook; onClose: () => void }) {
  const [items, setItems] = useState<WebhookDelivery[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const gen = useRef(0);
  const path = `/v1/webhooks/${webhook.id}/deliveries`;

  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    setError(null);
    try {
      const page = await api<WebhookDeliveryPage>(`${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (g !== gen.current) return;
      setItems((had) => (cursor ? [...(had ?? []), ...page.items.filter((d) => !had?.some((x) => x.id === d.id))] : page.items));
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [path]);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);

  async function act(what: string, work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(what);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Calls</DialogTitle>
          <DialogDescription className="break-all">{webhook.url}, the last 30 days.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={!!busy || !webhook.active} onClick={() => void act('test', async () => { await api(`/v1/webhooks/${webhook.id}/test`, { method: 'POST' }); await load(); })}><Send /> {busy === 'test' ? 'Sending…' : 'Send a test'}</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act('refresh', () => load())}>Refresh</Button>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!items && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
        {items?.length === 0 && <p className="text-sm text-muted-foreground">Nothing sent yet.</p>}
        {!!items?.length && (
          <ul className="divide-y text-sm">
            {items.map((d) => (
              <li key={d.id} className="grid gap-1 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 font-medium">
                      {d.event === 'ping' ? 'Test' : WEBHOOK_EVENTS[d.event]?.label ?? d.event}
                      {d.status === 'sent' ? <Badge variant="success">Sent</Badge> : <Badge variant="outline" className={d.lastError ? 'border-destructive/40 text-destructive' : undefined}>{d.status === 'failed' ? 'Failed' : d.attempts ? 'Trying again' : 'Waiting'}</Badge>}
                    </p>
                    <p className="text-xs text-muted-foreground">{new Date(d.createdAt).toLocaleString()} · {outcome(d)}{d.nextAt && d.lastError && ` · next try ${new Date(d.nextAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`}</p>
                    {d.sentTo && d.sentTo !== webhook.url && <p className="text-xs break-all text-muted-foreground">Went to {d.sentTo}</p>}
                  </div>
                  {d.status !== 'pending' && webhook.active && (
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act(d.id, async () => {
                      const now = await api<WebhookDelivery>(`${path}/${d.id}/again`, { method: 'POST', body: { expectedRevision: webhook.revision } });
                      setItems((had) => had?.map((x) => (x.id === now.id ? now : x)) ?? null);
                    })}>{busy === d.id ? 'Sending…' : 'Send again'}</Button>
                  )}
                </div>
                <details className="min-w-0">
                  <summary className="cursor-pointer text-xs text-muted-foreground">What it said</summary>
                  <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(d.data, null, 2)}</pre>
                </details>
              </li>
            ))}
          </ul>
        )}
        {next && <Button variant="outline" size="sm" className="w-fit" disabled={!!busy} onClick={() => void act('more', () => load(next))}>{busy === 'more' ? 'Loading…' : 'Show more'}</Button>}
      </DialogContent>
    </Dialog>
  );
}
