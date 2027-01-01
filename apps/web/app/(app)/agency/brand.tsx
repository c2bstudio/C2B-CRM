'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { saveBrandInput, type AgencyBrand } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { brandVars, contrast } from '@/lib/brand';
import { toLogo } from '@/lib/logo';
import { errorMessage, SavedNote, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { DomainCard } from '../domain-card';
import { LoadingLines } from '../loading-parts';

const NEEDS_PLAN = 'This comes with the Agency plan. Change your plan under Plan and billing.';

/** The agency's own name, look and domains, in place of ours. For its owners. */
export function AgencyBranding() {
  const [data, setData] = useState<AgencyBrand | null>(null);
  /** Counts loads: the form starts again from what was loaded. */
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setError(null);
    try {
      const next = await api<AgencyBrand>('/v1/brand');
      if (mine === latest.current) { setData(next); setVersion((n) => n + 1); }
    } catch (err) {
      if (mine === latest.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { latest.current++; }; }, [load]);

  if (!data) {
    return error ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>
      : <LoadingLines label="Loading your brand…" />;
  }
  const off = (on: boolean) => (!data.allowed ? NEEDS_PLAN : !on ? 'This is not set up on this server yet.' : null);
  return (
    <section aria-label="Your brand" className="grid grid-cols-1 gap-6">
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>}
      <Look key={version} data={data} onSaved={(next) => setData((d) => ({ ...next, ...(d && { app: d.app, mail: d.mail }) }))} reload={() => void load()} />
      <DomainCard kind="app" title="Your address for the app" about="Your team and your clients sign in here, and links in emails lead here." example="app.youragency.in"
        off={off(data.webOn)} stopped={data.allowed ? null : 'Your plan no longer includes this. The address still opens for people who have a link to it, in our name; new links use our own address.'} domain={data.app} onChange={(app) => setData((d) => d && { ...d, app })} />
      <DomainCard kind="mail" title="Your address for email" about="Invoices, invitations and reminders come from here instead of from us." example="youragency.in"
        off={off(data.mailOn)} stopped={data.allowed ? null : 'Your plan no longer includes this. Emails go out from our own address until it does.'} domain={data.mail} onChange={(mail) => setData((d) => d && { ...d, mail })} />
    </section>
  );
}

const saved = ({ brand }: AgencyBrand) => ({ name: brand?.name ?? '', color: brand?.color ?? '#0f766e', logo: brand?.logo ?? null });

function Look({ data, onSaved, reload }: { data: AgencyBrand; onSaved: (d: AgencyBrand) => void; reload: () => void }) {
  const { refresh } = useSession();
  const start = saved(data);
  const [v, setV] = useState(start);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** A logo is being made: everything that writes waits, so an answer does not replace the new logo. */
  const [reading, setReading] = useState(false);
  const dirty = JSON.stringify(v) !== JSON.stringify(start);
  useUnloadWarning(dirty);
  const off = busy || reading || !data.allowed;
  const set = (over: Partial<typeof v>) => { setV((x) => ({ ...x, ...over })); setDone(false); };
  const faint = contrast(v.color, '#ffffff') < 3;

  async function pick(file: File | undefined) {
    if (!file) return;
    setReading(true);
    setError(null);
    try { set({ logo: await toLogo(file) }); } catch (err) { setError((err as Error).message); } finally { setReading(false); }
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    const parsed = saveBrandInput.safeParse({ ...v, expectedRevision: data.brand?.revision ?? 0 });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the brand');
    setBusy(true);
    setError(null);
    try {
      const next = await api<AgencyBrand>('/v1/brand', { method: 'PUT', body: parsed.data });
      setV(saved(next)); // as it was stored: without spaces around the name
      onSaved(next);
      setDone(true);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  async function clear() {
    if (!confirm(`Use our look again? Your name, logo and colour are deleted${dirty ? ', and what you changed here is lost' : ''}.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/brand?expectedRevision=${data.brand!.revision}`, { method: 'DELETE' });
      reload();
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Your brand</CardTitle><CardDescription>Your name, logo and colour instead of ours, on every page and email of your client workspaces.</CardDescription></CardHeader>
      <CardContent>
        {!data.allowed && <p className="mb-4 text-sm text-muted-foreground">{NEEDS_PLAN}</p>}
        <form noValidate onSubmit={(e) => void save(e)} className="grid gap-4">
          <Field label="Name" htmlFor="brand-name"><Input id="brand-name" value={v.name} maxLength={60} disabled={off} onChange={(e) => set({ name: e.target.value })} /></Field>
          <Field label="Colour" htmlFor="brand-color"><Input id="brand-color" type="color" className="h-9 w-20 p-1" value={v.color} disabled={off} onChange={(e) => set({ color: e.target.value })} /></Field>
          {faint && <p role="status" className="text-sm">This colour is hard to see on white. We darken it for text and use dark letters on it, but a stronger colour looks better.</p>}
          <div className="grid gap-2">
            <p className="text-sm font-medium">Logo</p>
            {v.logo && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={v.logo} alt="Your logo" className="max-h-16 max-w-56 rounded-md border bg-white object-contain object-left p-1" />
            )}
            <div className="flex flex-wrap gap-2">
              <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; void pick(file); }} />
              <Button type="button" variant="outline" size="sm" disabled={off} onClick={() => picker.current?.click()}><ImagePlus /> {v.logo ? 'Change' : 'Add a logo'}</Button>
              {v.logo && <Button type="button" variant="ghost" size="sm" disabled={off} onClick={() => set({ logo: null })}><X /> Remove</Button>}
            </div>
          </div>
          <div style={brandVars(v.color)} className="flex flex-wrap items-center gap-3 rounded-md border p-3" aria-label="How it looks" role="group">
            <span className="text-sm font-semibold break-all text-brand-strong">{v.name || 'Your name'}</span>
            <span className="rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground">A button</span>
          </div>
          {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{error.includes('Reload') && <Button type="button" size="sm" variant="outline" className="w-fit" onClick={reload}>Load the latest</Button>}</div>}
          <div className="flex flex-wrap items-center justify-end gap-3">
            <SavedNote show={done && !dirty} />
            {data.brand && <Button type="button" variant="outline" disabled={busy || reading} onClick={() => void clear()}>Use our look again</Button>}
            <Button type="submit" disabled={off || !dirty}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
